import { NextResponse } from 'next/server';
import pool from '@/lib/stock_movement_db';
import { RowDataPacket } from 'mysql2/promise';

export const dynamic = 'force-dynamic';

// Confirmed auction lots (one row per lot) for the Certification Position "Cooperatives" tab.
// Aggregation by certificate / cooperative / buyer is done in the page.
export async function GET() {
  try {
    if (!pool) throw new Error('Database pool not initialized');

    const [rows] = await pool.query<RowDataPacket[]>(`
      SELECT id, season, sale_number, lot_number, grower_marks, grade, weight,
             price_usd_50, quality, certifications, cooperative, buyer, created_at
      FROM auction_confirmations
      WHERE weight > 0
      ORDER BY season DESC, id DESC
    `);

    return NextResponse.json({ data: rows }, { status: 200 });
  } catch (error: any) {
    console.error('Fetch cooperative sales error:', error);
    return NextResponse.json({ message: 'Failed to fetch cooperative sales', error: error.message }, { status: 500 });
  }
}
