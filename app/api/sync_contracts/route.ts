import { NextResponse } from 'next/server';
import { execFile } from 'child_process';
import path from 'path';
import { RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import pool, { query } from '@/lib/stock_movement_db';
import { buildNewContracts, LogisticsRow } from '@/lib/logistics_contracts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Runs scripts/fetch_logistics_contracts.py (SQL Server, Windows login of the account running this server).
function fetchLogisticsRows(): Promise<LogisticsRow[]> {
    const python = process.env.PYTHON_BIN || 'python';
    const script = path.join(process.cwd(), 'scripts', 'fetch_logistics_contracts.py');

    return new Promise((resolve, reject) => {
        execFile(python, [script], { timeout: 120_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
            if (error) {
                const detail = (stderr || '').trim() || error.message;
                return reject(new Error(detail));
            }
            try {
                resolve(JSON.parse(stdout));
            } catch {
                reject(new Error('Logistics query returned unreadable output.'));
            }
        });
    });
}

export async function POST() {
    try {
        let rows: LogisticsRow[];
        try {
            rows = await fetchLogisticsRows();
        } catch (e: any) {
            console.error('Logistics fetch failed:', e.message);
            return NextResponse.json({ error: `Could not read the logistics report: ${e.message}` }, { status: 502 });
        }

        const existing = await query<RowDataPacket[]>({ query: `SELECT contract_number FROM sale_contract` });
        const existingNumbers = new Set((existing || []).map(r => String(r.contract_number ?? '').trim()));

        const { contracts, skipped } = buildNewContracts(rows, existingNumbers);

        if (contracts.length > 0) {
            const connection = await pool!.getConnection();
            try {
                await connection.beginTransaction();

                // Make sure every certificate we are about to attach exists, then map name -> id.
                const certNames = Array.from(new Set(contracts.flatMap(c => c.certifications)));
                const certIds = new Map<string, number>();
                if (certNames.length > 0) {
                    const [found] = await connection.query<RowDataPacket[]>(
                        `SELECT id, certificate FROM certifications WHERE certificate IN (?)`, [certNames]
                    );
                    found.forEach(r => certIds.set(r.certificate, r.id));
                    for (const name of certNames.filter(n => !certIds.has(n))) {
                        const [res] = await connection.query<ResultSetHeader>(`INSERT INTO certifications (certificate) VALUES (?)`, [name]);
                        certIds.set(name, res.insertId);
                    }
                }

                const junction: [number, number][] = [];
                for (const c of contracts) {
                    const [res] = await connection.query<ResultSetHeader>(
                        `INSERT INTO sale_contract (contract_number, client, weight_kilos, shipping_date, certs_declared, executed)
                         VALUES (?, ?, ?, ?, 0, 0)`,
                        [c.contract_number, c.client, c.weight_kilos, c.shipping_date]
                    );
                    c.certifications.forEach(name => junction.push([res.insertId, certIds.get(name)!]));
                }

                if (junction.length > 0) {
                    await connection.query(
                        `INSERT IGNORE INTO sale_contract_certification (sale_contract_id, certification_id) VALUES ?`, [junction]
                    );
                }

                await connection.commit();
            } catch (e) {
                await connection.rollback();
                throw e;
            } finally {
                connection.release();
            }
        }

        return NextResponse.json({
            success: true,
            scanned: rows.length,
            created: contracts.map(c => ({
                contract_number: c.contract_number,
                client: c.client,
                weight_kilos: c.weight_kilos,
                shipping_date: c.shipping_date,
                certifications: c.certifications,
                source_rows: c.source_rows,
            })),
            skipped,
        });
    } catch (error: any) {
        console.error('Database error during contract sync:', error);
        return NextResponse.json({ error: 'Failed to sync contracts' }, { status: 500 });
    }
}
