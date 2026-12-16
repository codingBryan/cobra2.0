import { NextResponse } from 'next/server';
import pool from '@/lib/stock_movement_db';
import { RowDataPacket } from 'mysql2/promise';

export const dynamic = 'force-dynamic';

// Distinct season values (e.g. "2026/27"), newest first, taken from auction_confirmations.
// Used by the Auction Confirmations upload modal.
export async function GET() {
  try {
    if (!pool) throw new Error('Database pool not initialized');

    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT DISTINCT season FROM auction_confirmations WHERE season IS NOT NULL AND season <> '' ORDER BY season DESC`
    );
    const seasons = rows.map(r => String(r.season).trim()).filter(Boolean);
    return NextResponse.json({ seasons }, { status: 200 });
  } catch (error: any) {
    console.error('Fetch auction seasons error:', error);
    return NextResponse.json({ message: 'Failed to fetch seasons', error: error.message }, { status: 500 });
  }
}
