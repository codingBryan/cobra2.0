import * as XLSX from 'xlsx';
import { query } from "@/lib/stock_movement_db"; 
import { RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { CurrentStockRow, DailyGradeActivity, DailyOutbound, DailyStrategyActivity, GdiRow, GradeAdjustmentTotals, GradeInboundTotals, GradeOutboundTotals, GradeProcessingTotals, InitializedActivityRecords, InstructedBatch, OutboundRow, PreviousClosingStock, ProcessDetails, ProcessingAnalysisRow, ProcessSummary, StaRow, StiRow, StockData, StockRow, StockSummary, StockTransferInstruction, StrategyAdjustmentTotals, StrategyInboundTotals, StrategyOutboundTotals, StrategyProcessingTotals, StrategyRow, UndefinedRow } from '@/custom_utilities/custom_types';


/**
 * Safely parses a value (string or number) into a float.
 * Returns 0 if the value is null, undefined, or not a valid number.
 */
function parseSafeFloat(value: any): number {
  if (value === null || value === undefined) return 0;
  const num = parseFloat(value.toString());
  return isNaN(num) ? 0 : num;
}

/**
 * Formats a JavaScript Date object into a 'YYYY-MM-DD' string for MySQL.
 */
function formatDateForMySQL(date: Date): string {
  // 1. Get the components using LOCAL time, not UTC
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0'); // Months are 0-indexed (Jan = 0)
  const day = String(date.getDate()).padStart(2, '0');

  // 2. Return strict YYYY-MM-DD format
  return `${year}-${month}-${day}`;
}

// --- START: Timezone-Safe Date Formatter ---
/**
 * Formats a Date object to a 'YYYY-MM-DD' string based on its *local* date parts,
 * ignoring timezone conversions. This prevents off-by-one day errors.
 * @param date The Date object to format.
 * @returns A string in 'YYYY-MM-DD' format.
 */
function formatDateAsLocal_YYYYMMDD(date: Date): string {
  if (!(date instanceof Date)) {
    console.warn("Invalid date passed to formatDateAsLocal_YYYYMMDD:", date);
    // Try to recover if it's a date string
    const d = new Date(date);
    if (isNaN(d.getTime())) {
      return ""; // Return empty string for invalid dates
    }
    date = d;
  }
  
  const year = date.getFullYear();
  // getMonth() is 0-indexed (0=Jan), so we add 1
  const month = (date.getMonth() + 1).toString().padStart(2, '0');
  // getDate() is 1-indexed
  const day = date.getDate().toString().padStart(2, '0');
  
  return `${year}-${month}-${day}`;
}

/**
 * Finds all pending batches in the DB and updates their status if the
 * Excel file shows them as 'Completed'.
 * @param allRows All rows read from the Excel file.
 * @returns A Set of sti_id numbers that were affected by the updates.
 */
async function syncPendingBatches(allRows: StiRow[]): Promise<Set<number>> {
  console.log("[SYNC] Starting sync of pending batches...");

  // Create a lookup map from the Excel file for fast checking
  // Key: "Batch No.-Transaction No.", Value: "Stock Transfer Status"
  const fileStatusMap = new Map<string, string>();
  allRows.forEach(row => {
    const batchNum = row['Batch No.']?.toString();
    const transNum = row['Transaction No.']?.toString();
    if (batchNum && transNum) {
      const key = `${batchNum}-${transNum}`;
      fileStatusMap.set(key, row['Stock Transfer Status']?.toString() || ''); // <-- FIX: Ensure value is a string
    }
  });
  console.log(`[SYNC] Built status map with ${fileStatusMap.size} entries from file.`);

  // Get all batches from DB that are not yet completed
  const pendingBatches = await query<RowDataPacket[]>({ // <-- FIX: Expect RowDataPacket[] from DB
    query: `
      SELECT id, batch_number, transaction_number, sti_id 
      FROM instructed_batches 
      WHERE status = 'fully_pending' OR status = 'partially_delivered'
    `,
    values: []
  });

  if (pendingBatches && pendingBatches.length === 0) {
    console.log("[SYNC] No pending batches found in database. Skipping sync.");
    return new Set<number>();
  }
  console.log(`[SYNC] Found ${pendingBatches && pendingBatches.length} pending batches in DB to check.`);

  const affectedStiIds = new Set<number>();
  const updatePromises: Promise<any>[] = [];

  // FIX: Cast the array from RowDataPacket[] to the type we know it is
  for (const batch of pendingBatches as (InstructedBatch & { id: number })[]) { 
    const key = `${batch.batch_number}-${batch.transaction_number}`;
    const fileStatus = fileStatusMap.get(key);

    // If the file shows this batch is now 'Completed', update it in the DB
    if (fileStatus === 'Completed') {
      console.log(`[SYNC] Batch ${batch.batch_number} is 'Completed' in file. Updating DB...`);
      updatePromises.push(
        query<ResultSetHeader>({
          query: `UPDATE instructed_batches SET status = 'completed' WHERE id = ?`,
          values: [batch.id]
        })
      );
      // Track the parent STI ID so its status can be updated
      affectedStiIds.add(batch.sti_id);
    }
  }

  // Run all updates in parallel
  await Promise.all(updatePromises);
  console.log(`[SYNC] Pending batch sync complete. ${updatePromises.length} batches updated.`);
  return affectedStiIds;
}


/**
 * Recalculates and updates the status of parent STIs based on their child batch statuses.
 * @param stiIdsToUpdate A Set of STI IDs to check and update.
 */
async function updateStiHeaderStatuses(stiIdsToUpdate: Set<number>) {
  if (stiIdsToUpdate.size === 0) {
    console.log("[STATUS UPDATE] No STI headers to update.");
    return;
  }
  
  console.log(`[STATUS UPDATE] Updating statuses for ${stiIdsToUpdate.size} STI headers...`);
  const stiIdArray = [...stiIdsToUpdate];

  try {
    // 1. Get the aggregated status of all batches for each affected STI
    const placeholders = stiIdArray.map(() => '?').join(',');
    const statusQuery = `
      SELECT
        sti_id,
        COUNT(*) AS total_batches,
        SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_batches,
        SUM(CASE WHEN status = 'fully_pending' THEN 1 ELSE 0 END) AS pending_batches
      FROM instructed_batches
      WHERE sti_id IN (${placeholders}) 
      GROUP BY sti_id
    `;
    
    const batchStats = await query<RowDataPacket[]>({
      query: statusQuery,
      values: stiIdArray
    });

    const updatePromises: Promise<any>[] = [];

    // 2. Determine and apply the new status for each STI
    if (batchStats) {
      for (const stat of batchStats) {
      const { sti_id, total_batches, completed_batches, pending_batches } = stat;
      let newStatus: string;

      if (total_batches == completed_batches) {
        newStatus = 'Closed'; // All batches are completed
      } else if (total_batches == pending_batches) {
        newStatus = 'Fully Pending'; // All batches are still pending
      } else {
        newStatus = 'Partially Pending'; // A mix of statuses
      }

      console.log(`[STATUS UPDATE] STI ${sti_id}: Total: ${total_batches}, Completed: ${completed_batches}, Pending: ${pending_batches}. New Status: ${newStatus}`);
      
      updatePromises.push(
        query<ResultSetHeader>({
          query: `UPDATE stock_transfer_instructions SET status = ? WHERE id = ?`,
          values: [newStatus, sti_id]
        })
      );
    }
    }

    // Run all updates in parallel
    await Promise.all(updatePromises);
    console.log(`[STATUS UPDATE] Successfully updated ${updatePromises.length} STI header statuses.`);

  } catch (error) {
    console.error("[STATUS UPDATE] Error during STI header status update:", error);
    // Don't throw, as this is a secondary operation
  }
}

/**
 * Reads the 'sti_file', filters by date, aggregates STI data, updates the
 * `stock_transfer_instructions` table, inserts new batches, syncs pending
 * batch statuses, and rolls up STI parent statuses.
 *
 * @param targetDate The specific date to filter transactions by.
 * @param stiFile The Excel file (File object) to process.
 * @returns A Promise resolving to the total delivered quantity for the target date.
 */
export async function processStiFile(
  stiFile: File | null, 
  summary_id: number,
  currentStockFile: File | null
): Promise<number> {
  console.log("--- processStiFile START ---");

  // --- 1. Read and Parse Excel File ---
  let allRows: any[];
  try {
    if (!stiFile) throw new Error("STI File is null or empty.");
    const buffer = await stiFile.arrayBuffer();
    const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true });
    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];

    if (!worksheet) throw new Error("STI file seems to be empty or invalid.");
    
    allRows = XLSX.utils.sheet_to_json<any>(worksheet, { range: 1 });
    console.log(`[Step 1] Rows read: ${allRows.length}`);
  } catch (error) {
    console.error("[Step 1] Failed to parse STI Excel:", error);
    throw error;
  }
  
  // --- 1.5 & 1.6: Build Strategy Map and Augment Rows (Combined) ---
  const stockStrategyMap = new Map<string, string>();
  if (currentStockFile) {
    try {
      const stockBuffer = await currentStockFile.arrayBuffer();
      const stockWorkbook = XLSX.read(stockBuffer, { type: 'buffer' }); 
      const stockWorksheet = stockWorkbook.Sheets[stockWorkbook.SheetNames[0]];
      if (stockWorksheet) {
        const stockRows = XLSX.utils.sheet_to_json<any>(stockWorksheet);
        stockRows.forEach(row => {
          const batchNo = row['Batch No.']?.toString().toUpperCase();
          if (batchNo) stockStrategyMap.set(batchNo, row['Position Strategy Allocation']);
        });
      }
    } catch (e) { console.error('[Step 1.5] Stock file error:', e); }
  }

  // Optimization: One pass for Strategy + Date Correction (Noon Fix)
  allRows.forEach((row: any) => {
    const batchNum = row['Batch No.']?.toString().toUpperCase();
    row['Strategy'] = batchNum ? (stockStrategyMap.get(batchNum) || 'UNDEFINED') : 'UNDEFINED';

    const dateFields = ['Transaction Date_1', 'Date', 'Storage Due Date'];
    dateFields.forEach(field => {
        const val = row[field]; 
        if (val instanceof Date) val.setTime(val.getTime() + (12 * 60 * 60 * 1000));
    });
  });

  // --- 2. Sync Existing Pending Batches ---
  let affectedStiIdsFromSync: Set<number> = new Set();
  try {
    // @ts-ignore - Assuming these exist in the wider scope/file
    affectedStiIdsFromSync = await syncPendingBatches(allRows);
  } catch (error) {
    console.error("[Step 2] Error during sync:", error);
  }

  // --- 3. Get latest arrival_date from DB & Filter Rows ---
  let dbLatestTime: number;
  try {
    const dbResult = await query({
      query: `SELECT arrival_date FROM instructed_batches ORDER BY arrival_date DESC LIMIT 1`
    });

    const rows = dbResult as any[];
    const latestDate = rows && rows.length > 0 ? rows[0].arrival_date : null;
    
    // OPTIMIZATION: Sentinel Fallback (-1).
    // If DB is empty, latestDate is null -> dbLatestTime = -1.
    // The filter check (timestamp > -1) will be TRUE for all valid Excel dates.
    dbLatestTime = latestDate ? new Date(latestDate).getTime() : -1;
    console.log(`[Step 3] Latest Arrival Date: ${latestDate || 'NONE (Processing all rows)'}`);
  } catch (error: any) {
    console.error(`[Step 3] DB Date Fetch failed: ${error.message}`);
    throw error;
  }

  const dateFilteredRows = allRows.filter(row => {
    const transactionDate = row['Transaction Date_1'] as unknown as Date;
    return (
      transactionDate instanceof Date && 
      !isNaN(transactionDate.getTime()) && 
      transactionDate.getTime() > dbLatestTime
    );
  });

  if (dateFilteredRows.length === 0) {
    // @ts-ignore
    await updateStiHeaderStatuses(affectedStiIdsFromSync);
    console.log("--- processStiFile END (No new data) ---");
    return 0; 
  }

  // --- 4. Calculate Total Delivered Qty ---
  const total_delivered_qty = dateFilteredRows.reduce((acc, row) => acc + parseSafeFloat(row['Qty._2']), 0);

  // --- 5. Aggregate STI Data ---
  const uniqueStiStrings = [...new Set(dateFilteredRows.map(row => row['Number']?.toString()).filter(Boolean))] as string[];
  const aggregatedStis: any[] = [];

  for (const stiNum of uniqueStiStrings) {
    const matchingRows = allRows.filter(row => row['Number']?.toString() === stiNum);
    if (matchingRows.length === 0) continue;

    aggregatedStis.push({
      sti_number: stiNum,
      instructed_date: matchingRows[0]['Date'] as unknown as Date,
      instructed_qty: matchingRows.reduce((acc, r) => acc + parseSafeFloat(r['Qty.']), 0),
      delivered_qty: matchingRows.reduce((acc, r) => acc + parseSafeFloat(r['Qty._2']), 0),
      loss_gain: matchingRows.reduce((acc, r) => acc + parseSafeFloat(r['Qty._3']), 0),
    });
  }

  // --- 6. Upsert STIs ---
  for (const sti of aggregatedStis) {
    const upsertQuery = `
      INSERT INTO stock_transfer_instructions 
        (summary_id, sti_number, instructed_date, instructed_qty, delivered_qty, loss_gain)
      VALUES (?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        summary_id = VALUES(summary_id), instructed_date = VALUES(instructed_date),
        instructed_qty = VALUES(instructed_qty), delivered_qty = VALUES(delivered_qty), loss_gain = VALUES(loss_gain)
    `;
    await query({
      query: upsertQuery,
      values: [summary_id, sti.sti_number, formatDateForMySQL(sti.instructed_date), sti.instructed_qty, sti.delivered_qty, sti.loss_gain]
    });
  }

  // --- 7. Map STI Numbers to IDs ---
  const stiRows = await query<any[]>({
    query: `SELECT id, sti_number FROM stock_transfer_instructions WHERE sti_number IN (?)`,
    values: [uniqueStiStrings]
  });
  
  const stiNumberToIdMap = new Map<string, number>();
  const affectedStiIdsFromUpsert = new Set<number>();
  (stiRows || []).forEach(row => {
    stiNumberToIdMap.set(row.sti_number, row.id);
    affectedStiIdsFromUpsert.add(row.id); 
  });

  // --- 8 & 9. Filter New Batches ---
  const newBatchesToInsert: any[] = [];
  for (const row of dateFilteredRows) {
    const batch_number = row['Batch No.']?.toString();
    const transaction_number = row['Transaction No.']?.toString();
    const arrival_date = row['Transaction Date_1'] as unknown as Date;
    const sti_num = row['Number']?.toString();
    const sti_id = sti_num ? stiNumberToIdMap.get(sti_num) : null;

    if (!batch_number || !transaction_number || !arrival_date || !sti_id) continue;

    const existing = await query<any[]>({
      query: `SELECT id FROM instructed_batches WHERE batch_number = ? AND transaction_number = ? AND arrival_date = ?`,
      values: [batch_number, transaction_number, formatDateForMySQL(arrival_date)]
    });
    if (existing && existing.length > 0) continue;

    const del_qty = parseSafeFloat(row['Qty._2']);
    const status_raw = row['Stock Transfer Status'];
    let status = status_raw === 'Completed' ? 'completed' : (del_qty > 0 ? 'partially_delivered' : 'fully_pending');

    newBatchesToInsert.push([
      summary_id, sti_id, row['Item Name'] || 'UNKNOWN', row['Strategy'] || 'UNDEFINED',
      parseSafeFloat(row['Qty.']), del_qty, parseSafeFloat(row['Qty._5']),
      parseSafeFloat(row['Qty._3']), status, row['From WareHouse - Zone'] || 'UNDEFINED',
      row['Storage Due Date'] instanceof Date ? formatDateForMySQL(row['Storage Due Date'] as Date) : null,
      formatDateForMySQL(arrival_date), transaction_number, batch_number
    ]);
  }

  // --- 10. Bulk Insert ---
  if (newBatchesToInsert.length > 0) {
    await query({
      query: `INSERT INTO instructed_batches (summary_id, sti_id, grade, strategy, instructed_qty, delivered_qty, balance_to_transfer, loss_gain_qty, status, from_location, due_date, arrival_date, transaction_number, batch_number) VALUES ?`,
      values: [newBatchesToInsert]
    });
  }

  // --- 11 & 12. Finalize ---
  // @ts-ignore
  await updateStiHeaderStatuses(new Set([...affectedStiIdsFromSync, ...affectedStiIdsFromUpsert]));
  return total_delivered_qty;
}


/**
 * A cache to store summary IDs for dates already processed in this run.
 * Maps a YYYY-MM-DD string to a summary_id.
 */
const summaryCache = new Map<string, number>();

/**
 * Finds a daily_stock_summary for the given date, or creates a new one
 * with 0 values if it doesn't exist.
 * @param summaryDate The date to find or create a summary for.
 * @returns A Promise resolving to the ID of the summary record.
 */
async function getOrCreateDailySummary(summaryDate: Date): Promise<number|undefined> {
  const dateString = formatDateForMySQL(summaryDate);

  // 1. Check cache first
  if (summaryCache.has(dateString)) {
    return summaryCache.get(dateString)!;
  }

  // 2. Check database
  const selectQuery = `SELECT id FROM daily_stock_summaries WHERE date = ?`;
  const existingSummary = (await query<RowDataPacket[]>({
    query: selectQuery,
    values: [dateString],
  })) as { id: number }[];

  if (existingSummary.length > 0) {
    const summaryId = existingSummary[0].id;
    summaryCache.set(dateString, summaryId); // Add to cache
    return summaryId;
  }

  // 3. Create new "test object" summary if not found
  console.log(
    `[getOrCreateDailySummary] No summary found for ${dateString}. Creating new one.`
  );
  const insertQuery = `
    INSERT INTO daily_stock_summaries (
      date, total_opening_qty, total_to_processing_qty, 
      total_from_processing_qty, total_loss_gain_qty, total_inbound_qty, 
      total_outbound_qty, total_stock_adjustment_qty, 
      total_xbs_closing_stock, total_regrade_discrepancy
    ) VALUES (?, 0, 0, 0, 0, 0, 0, 0, 0, 0)
  `;
  const result = await query<ResultSetHeader>({
    query: insertQuery,
    values: [dateString],
  });

  let newSummaryId:number|undefined = undefined;
  if (result) {
    newSummaryId = result.insertId;
    summaryCache.set(dateString, newSummaryId); // Add new one to cache
  }
  
  return newSummaryId;
}


export async function processOutbounds(
  gdiFile: File | null,
  currentStockFile: File | null,
  summary_id: number
): Promise<{ totalOutbound: number, groupedData: [string, number][] }> {
  
  let dbLatestTime: number;
  try {
    const dbResult = await query({
      query: `SELECT dispatch_date FROM daily_outbounds ORDER BY dispatch_date DESC LIMIT 1`
    });

    const rows = dbResult as any[];
    const latestDateStr = rows && rows.length > 0 ? rows[0].dispatch_date : null;

    // SENTINEL FALLBACK: If no row found, -1 allows all rows (> -1)
    dbLatestTime = latestDateStr ? new Date(latestDateStr).getTime() : -1;
    console.log(`[Step 1] Latest DB Date: ${latestDateStr || 'NONE (Processing all rows)'}`);
  } catch (error: any) {
    console.error(`[Step 1] DB Date Fetch failed: ${error.message}`);
    throw error;
  }

  const stockStrategyMap = new Map<string, string>();
  if (currentStockFile) {
    try {
      const stockBuffer = await currentStockFile.arrayBuffer();
      const stockWorkbook = XLSX.read(stockBuffer, { type: 'buffer' });
      const stockWorksheet = stockWorkbook.Sheets[stockWorkbook.SheetNames[0]];
      if (stockWorksheet) {
        const stockRows = XLSX.utils.sheet_to_json<any>(stockWorksheet);
        stockRows.forEach(row => {
          const batchNo = row['Batch No.']?.toString().toUpperCase();
          if (batchNo) stockStrategyMap.set(batchNo, row['Position Strategy Allocation']);
        });
      }
    } catch (e) { console.error(`[Step 2] Stock file error: ${e}`); }
  }

  let allRows: any[];
  try {
    if (!gdiFile) throw new Error('GDI File is null.');
    const buffer = await gdiFile.arrayBuffer();
    const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true });
    const worksheet = workbook.Sheets[workbook.SheetNames[0]];
    if (!worksheet) throw new Error('Worksheet is invalid.');
    
    allRows = XLSX.utils.sheet_to_json(worksheet, { range: 1 });
    allRows.forEach((row: any) => {
      const val = row['DC Date'];
      if (val instanceof Date) val.setTime(val.getTime() + (12 * 60 * 60 * 1000));
    });
  } catch (error) {
    console.error('[Step 3] Parsing error:', error);
    throw error;
  }

  const dateFilteredRows = allRows.filter((row: any) => {
    const dcDate = row['DC Date'] as unknown as Date;
    return (dcDate instanceof Date && !isNaN(dcDate.getTime()) && dcDate.getTime() > dbLatestTime);
  });

  if (dateFilteredRows.length === 0) return { totalOutbound: 0, groupedData: [] };

  const insertPromises: Promise<any>[] = [];
  const grouped: Record<string, number> = {};
  let totalOutbound = 0;

  for (const row of dateFilteredRows) {
    const tNum = row['Ticket No.']?.toString();
    const gNo = row['GDI No']?.toString();
    const dcNo = row['DC No.']?.toString();
    const grade = row['Item Code_1']?.toString();
    const dcDate = row['DC Date'] as unknown as Date;
    const bNo = row['Batch No.']?.toString(); 

    if (!tNum || !gNo || !dcNo || !grade || !(dcDate instanceof Date)) continue;

    const existing = await query<RowDataPacket[]>({
        query: `SELECT id FROM daily_outbounds WHERE ticket_numbers = ? AND dispatch_number = ? AND dispatch_dc_numbers = ? AND dispatched_grade = ?`,
        values: [tNum, gNo, dcNo, grade],
    });

    if (existing && existing.length === 0) {
      const strategy = bNo ? (stockStrategyMap.get(bNo.toUpperCase()) || 'UNDEFINED') : 'UNDEFINED';
      const qty = parseSafeFloat(row['Qty.']);
      insertPromises.push(query({
        query: `INSERT INTO daily_outbounds (summary_id, dispatch_date, dispatch_dc_numbers, dispatch_number, dispatched_grade, dispatched_quantity, dispatched_strategy, ticket_numbers, batch_number) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        values: [summary_id, formatDateAsLocal_YYYYMMDD(dcDate), dcNo, gNo, grade, qty, strategy, tNum, bNo || 'N/A']
      }));
    }

    const qtyForGroup = parseSafeFloat(row['Qty.']);
    grouped[grade] = (grouped[grade] || 0) + qtyForGroup;
    totalOutbound += qtyForGroup;
  }

  if (insertPromises.length > 0) await Promise.all(insertPromises);
  return { totalOutbound, groupedData: Object.entries(grouped) };
}

/**
 * Finds or creates a daily summary row for today.
 * 1. Checks if a row for today's date already exists.
 * 2. If yes, returns that row's ID.
 * 3. If no, fetches the previous day's closing stock to use as today's opening stock.
 * 4. Creates a new row for today, initializing all other values to 0.
 * 5. Returns the new row's ID.
 * * @returns {Promise<number>} The ID of the daily_stock_summaries row for today.
 */
export async function initialize_daily_summary(): Promise<number> {
  
  const today = new Date();
  const todayString = formatDateAsLocal_YYYYMMDD(today);

  // 1. Check if a summary for today already exists
  try {
    const checkQuery = `SELECT id FROM daily_stock_summaries WHERE date = ? LIMIT 1`;
    const existingRows = await query<RowDataPacket[]>({
        query: checkQuery,
        values: [todayString]
    });

    // 2. If it exists, return that ID immediately
    // This makes the function idempotent (safe to run multiple times)
    if (existingRows && existingRows.length > 0) {
        console.log(`[INIT] Summary for today (${todayString}) already exists. ID: ${existingRows[0].id}`);
        return existingRows[0].id as number;
    }
  } catch (e) {
      console.error("[INIT] Error checking for existing summary:", e);
      throw e; // Fail fast
  }

  console.log(`[INIT] No summary found for ${todayString}. Creating a new one...`);

  // 3. If it doesn't exist, get the opening_qty from the *previous* day.
  let total_opening_qty = 0;
  try {
    const openingQtyQuery = `SELECT total_xbs_closing_stock FROM daily_stock_summaries WHERE date < ? ORDER BY date DESC LIMIT 1`;
    const openingQtyResult = await query<RowDataPacket[]>({
        query: openingQtyQuery,
        values: [todayString]
    });

    if (openingQtyResult && openingQtyResult.length > 0) {
        total_opening_qty = parseSafeFloat(openingQtyResult[0].total_xbs_closing_stock);
    }
    console.log(`[INIT] Fetched opening quantity from previous day: ${total_opening_qty}`);
  } catch (e) {
     console.error("[INIT] Error fetching opening quantity:", e);
     console.warn("[INIT] Defaulting opening quantity to 0.");
  }
  
  // 4. Create the new row with all values initialized
  try {
    const insertQuery = `
        INSERT INTO daily_stock_summaries (
            date, total_opening_qty, total_to_processing_qty, 
            total_from_processing_qty, total_loss_gain_qty, total_milling_loss_qty,
            total_inbound_qty, total_outbound_qty, total_stock_adjustment_qty,
            total_xbs_closing_stock, total_regrade_discrepancy
        ) VALUES (?, ?, 0, 0, 0, 0, 0, 0, 0, 0, 0)
    `;

    const result = await query<ResultSetHeader>({
        query: insertQuery,
        values: [todayString, total_opening_qty]
    });

    // 5. Return the new ID
    if (result) {
      return result.insertId;
    }
    else{
      return 0;
    }
    
    
  } catch (error) {
     console.error("[INIT] Error creating new summary row:", error);
     throw error;
  }
}






/**
 * processAdjustments
 * Optimizations:
 * 1. SQL Top-1: Retrieves only the latest date from DB (O(log N) with index).
 * 2. Sentinel Fallback: If DB is empty, uses -1 to allow all Excel rows to pass without extra logic.
 * 3. Integer Comparison: Pre-calculates numeric timestamps for ultra-fast filtering.
 * 4. Bulk Processing: Collects aggregation data during the same pass as the unique check.
 */
export async function processAdjustments(
  staFile: File | null,
  summary_id: number,
  currentStockFile: File | null
): Promise<{ totalAdjustment: number; groupedData: [string, number][] }> {
  console.log('--- processAdjustments START ---');

  // --- 1. Fetch Latest Date from DB ---
  let dbLatestTime: number;
  try {
    const dbResult = await query({
      query: `SELECT adjustment_date FROM stock_adjustment ORDER BY adjustment_date DESC LIMIT 1`
    });

    const rows = dbResult as any[];
    const latestDateStr = rows && rows.length > 0 ? rows[0].adjustment_date : null;

    // SENTINEL FALLBACK: If no row is found, -1 ensures all valid Excel dates (always > 0) pass the filter.
    dbLatestTime = latestDateStr ? new Date(latestDateStr).getTime() : -1;
    console.log(`[Step 1] Latest DB Date: ${latestDateStr || 'NONE (Processing all rows)'}`);
  } catch (error: any) {
    console.error(`[Step 1] DB Date Fetch failed: ${error.message}`);
    throw error;
  }

  // --- 2. Read Stock Strategy Map ---
  const stockStrategyMap = new Map<string, string>();
  if (currentStockFile) {
    try {
      const stockBuffer = await currentStockFile.arrayBuffer();
      const stockWorkbook = XLSX.read(stockBuffer, { type: 'buffer' });
      const stockWorksheet = stockWorkbook.Sheets[stockWorkbook.SheetNames[0]];
      if (stockWorksheet) {
        const stockRows = XLSX.utils.sheet_to_json<any>(stockWorksheet);
        stockRows.forEach(row => {
          const batchNo = row['Batch No.']?.toString().toUpperCase();
          if (batchNo) stockStrategyMap.set(batchNo, row['Position Strategy Allocation']);
        });
      }
    } catch (e) { console.error('[Step 2] Stock file error:', e); }
  }

  // --- 3. Parse and Fix STA File ---
  let allRows: any[];
  try {
    if (!staFile) throw new Error('STA File is null.');
    const buffer = await staFile.arrayBuffer();
    const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true });
    const worksheet = workbook.Sheets[workbook.SheetNames[0]];
    if (!worksheet) throw new Error('Worksheet is invalid.');
    
    allRows = XLSX.utils.sheet_to_json(worksheet, { range: 0 });
    
    // Applying Timezone Fix immediately after parse
    allRows.forEach((row: any) => {
      const val = row['SA Date'];
      if (val instanceof Date) val.setTime(val.getTime() + (12 * 60 * 60 * 1000));
    });
  } catch (error) {
    console.error('[Step 3] Parsing error:', error);
    throw error;
  }

  // --- 4. Filter Rows (Optimized Numeric Comparison) ---
  const dateFilteredRows = allRows.filter((row: any) => {
    const saDate = row['SA Date'] as unknown as Date;
    // Primitive number comparison is significantly faster than object/string comparison
    return (
      saDate instanceof Date && 
      !isNaN(saDate.getTime()) && 
      saDate.getTime() > dbLatestTime
    );
  });

  if (dateFilteredRows.length === 0) {
    console.warn('[Step 4] No new STA transactions found.');
    return { totalAdjustment: 0, groupedData: [] };
  }

  // --- 5. Process Inserts and Aggregation ---
  const insertPromises: Promise<any>[] = [];
  const grouped: Record<string, number> = {};
  let totalAdjustment = 0;

  for (const row of dateFilteredRows) {
    const batchNo = row['Batch No.']?.toString();
    const grade = row['Item Name']?.toString() || 'UNDEFINED';
    const qty = (typeof row['Qty.'] === 'number') ? row['Qty.'] : parseFloat(row['Qty.'] || '0');
    const saDate = row['SA Date'] as unknown as Date;
    const reason = row['Reason']?.toString() || 'N/A';

    if (!batchNo || !saDate) continue;

    // Deduplication check
    const existing = await query<RowDataPacket[]>({
        query: `SELECT id FROM stock_adjustment WHERE batch_number = ? AND grade = ? AND adjusted_quantity = ? AND adjustment_date = ?`,
        values: [batchNo, grade, qty, saDate.toISOString().split('T')[0]],
    });

    if (existing && existing.length === 0) {
      const strategy = stockStrategyMap.get(batchNo.toUpperCase()) || 'UNDEFINED';

      insertPromises.push(query({
        query: `INSERT INTO stock_adjustment (summary_id, adjustment_date, grade, adjusted_quantity, strategy, batch_number, reason) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        values: [summary_id, saDate.toISOString().split('T')[0], grade, qty, strategy.toUpperCase(), batchNo, reason]
      }));
    }

    // Accumulate results for the return object
    grouped[grade] = (grouped[grade] || 0) + qty;
    totalAdjustment += qty;
  }

  // Await all database inserts in parallel
  if (insertPromises.length > 0) await Promise.all(insertPromises);

  console.log(`--- processAdjustments END: Processed ${dateFilteredRows.length} rows ---`);
  return { totalAdjustment, groupedData: Object.entries(grouped) };
}

/**
 * Reads a stock CSV or Excel file and processes it to return a dataframe object
 * with summarized quantities based on type, item name, and strategy.
 *
 * @param {File | null} stockFile The 'current stock.csv' file as a File object.
 * @returns {Promise<StockData>} A promise that resolves to the dataframe object.
 */
export async function getStockDataframe(stockFile: File | null): Promise<StockData> {
  // 1. Initialize the accumulator variables
  let blocked_for_processing_quantity: number = 0;
  let work_in_progress_quantity: number = 0;
  let total_closing_balance: number = 0; // Spelling as requested
  const grades_closing_balances: Record<string, number> = {};
  const strategies_closing_balances: Record<string, number> = {};

  // --- 1. Read and Parse Excel/CSV File ---
  let allRows: StockRow[];
  try {
    let buffer: ArrayBuffer | null = null;
    if (stockFile != null) {
      buffer = await stockFile.arrayBuffer();
    }
    if (buffer === null) {
      console.error('Error: Stock File is null.');
      throw new Error('Stock File is null or empty. Please upload a valid file.');
    }

    // Read the file buffer
    // This works for both .xlsx and .csv
    const workbook = XLSX.read(buffer, { type: 'buffer' });
    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];

    if (!worksheet) {
      console.error('Error: Worksheet is invalid or empty.');
      throw new Error('Stock file seems to be empty or workbook is invalid.');
    }

    // Convert sheet to JSON. Assumes headers are in the first row.
    allRows = XLSX.utils.sheet_to_json<StockRow>(worksheet);
    console.log(`[getStockDataframe] Success. Total rows read: ${allRows.length}`);

  } catch (error: any) {
    console.error('[getStockDataframe] Failed to read or parse stock file:', error.message);
    throw error;
  }

  // --- 2. Process all rows ---
  for (const rowObject of allRows) {
    try {
      // Get the quantity, parse it as a number
      const qty = parseFloat(rowObject['Qty.'] as string);

      // Skip row if quantity is not a valid number
      if (isNaN(qty)) {
        continue;
      }

      // 2. Sum quantities based on 'Type'
      const type: string = rowObject['Type'] || '';
      if (type === 'PIL') {
        blocked_for_processing_quantity += qty;
      } else if (type === 'WIP') {
        work_in_progress_quantity += qty;
      } else if (type === 'WH') {
        total_closing_balance += qty;
      }

      // 3. Group and sum for grades_closing_balances
      const itemName: string = rowObject['Item Name'] || '';
      if (itemName) {
        grades_closing_balances[itemName] = (grades_closing_balances[itemName] || 0) + qty;
      }

      // 4. Group and sum for strategies_closing_balances
      const strategy: string = rowObject['Position Strategy Allocation'] || '';
      if (strategy) {
        strategies_closing_balances[strategy] = (strategies_closing_balances[strategy] || 0) + qty;
      }
    } catch (e: any) {
      // Log an error for a problematic row but continue processing
      console.error(`Error processing stock row: ${JSON.stringify(rowObject)}`, e.message);
    }
  }

  // 5. Return the final compiled object.
  return {
    blocked_for_processing_quantity,
    work_in_progress_quantity,
    total_closing_balance,
    grades_closing_balances,
    strategies_closing_balances
  };
}

/**
 * Converts an Excel serial date number to a JavaScript Date object.
 * Returns null if the input is not a valid Excel date number.
 * @param {any} excelDate The Excel date (which might be a number or string)
 * @returns {Date | null} A Date object or null.
 */
function convertExcelDate(excelDate: any): Date | null {
  if (typeof excelDate !== 'number' || excelDate < 1) {
    // It's not a number or it's a number that doesn't represent an Excel date
    return null;
  }
  // 25569 is the number of days from 1900-01-01 (Excel epoch) to 1970-01-01 (Unix epoch),
  // accounting for Excel's 1900 leap year bug.
  const milliseconds = (excelDate - 25569) * 86400 * 1000;
  const date = new Date(milliseconds);
  
  // Check for invalid date (e.g., if milliseconds calculation was off)
  if (isNaN(date.getTime())) {
    return null;
  }
  return date;
}


/**
 * Reads a specified Excel file and returns a list of
 * process objects with aggregated details.
 *
 * @param {Date} sinceDate The date to filter by. Only records with
 * 'Receipt Date' *after* this date will be processed.
 * @param {File | null} processingFile The 'processing analysis.xlsx' file as a File object.
 * @returns {Promise<Array<ProcessDetails>>} A promise that resolves to a list of process objects.
 */






export async function getProcessDetails(
  processingFile: File | null,
  currentStockFile: File | null
): Promise<any> { // Update the return type to Promise<ProcessSummary> based on your interfaces

  // --- STEP 1: Read the Current Stock CSV & Build Lookup Map (O(N)) ---
  const stockStrategyMap = new Map<string, string>();
  try {
    if (currentStockFile) {
      const stockBuffer = await currentStockFile.arrayBuffer();
      const stockWorkbook = XLSX.read(stockBuffer, { type: 'buffer' });
      const stockWorksheet = stockWorkbook.Sheets[stockWorkbook.SheetNames[0]];
      
      if (stockWorksheet) {
        const stockRows = XLSX.utils.sheet_to_json<any>(stockWorksheet);
        for (const row of stockRows) {
          if (row['Batch No.'] && row['Position Strategy Allocation']) {
            stockStrategyMap.set(String(row['Batch No.']).toUpperCase(), row['Position Strategy Allocation']);
          }
        }
      }
    }
  } catch (error: any) {
    console.error(`[getProcessDetails] Error reading current_stock_file: ${error.message}`);
  }

  // --- STEP 2: Read Processing Analysis file (O(N)) ---
  let allRows: any[];
  try {
    if (!processingFile) throw new Error('Processing File is null.');
    const buffer = await processingFile.arrayBuffer();
    const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true });
    
    const sheetName = 'Processing Analysis';
    const worksheet = workbook.Sheets[sheetName];
    if (!worksheet) throw new Error(`Worksheet "${sheetName}" not found.`);

    allRows = XLSX.utils.sheet_to_json<any>(worksheet, { range: 1 });
    if (allRows.length === 0) {
      return { processes: [], total_input_quantity: 0, total_output_quantity: 0, total_milling_loss: 0, total_processing_loss: 0 };
    }
    if (!allRows.some(r => r['Process Date'] !== undefined)) {
      console.warn(`[getProcessDetails] No "Process Date" column found in the Processing Analysis sheet — the weekly Processing Activities rollup will only use Receipt Date. Columns seen: ${Object.keys(allRows[0]).join(', ')}`);
    }
  } catch (error: any) {
    console.error(`[getProcessDetails] File parsing error: ${error.message}`);
    throw error;
  }
  
  // --- STEP 3: Single-Pass Aggregation (O(N) Complexity) ---
  const processMap = new Map<string, any>();
  let total_input_quantity = 0;
  let total_output_quantity = 0;
  let total_milling_loss = 0;
  let total_processing_loss = 0;

  // We iterate through the raw data EXACTLY ONCE
  for (const row of allRows) {
    const processNo = row['Process No.'];
    if (!processNo) continue; // Skip empty rows

    // 1. Initialize the process object if it's the first time we see this Process No.
    if (!processMap.has(processNo)) {
      const pLoss = (typeof row['Loss/Gain'] === 'number') ? row['Loss/Gain'] : parseFloat(row['Loss/Gain'] || '0');
      const mLoss = (typeof row['Milling Loss'] === 'number') ? row['Milling Loss'] : parseFloat(row['Milling Loss'] || '0');

      processMap.set(processNo, {
        process_number: processNo,
        process_type: row['Process Name'] || 'N/A',
        instructed_date: row['Issue Date'],
        processing_date: row['Receipt Date'],
        process_date: row['Process Date'] ?? null,
        input_item_names: {},
        input_batches: {},
        output_item_names: {},
        output_batches: {}, 
        processing_loss: pLoss, 
        milling_loss: mLoss,       
      });

      // Add to global loss totals only ONCE per process (since it's duplicated in the excel rows)
      total_milling_loss += mLoss;
      total_processing_loss += pLoss;
    }

    // 2. Grab the reference to the object so we can update its totals
    const process_object = processMap.get(processNo);
    if (!process_object.process_date && row['Process Date']) process_object.process_date = row['Process Date'];

    // 3. Process Input Quantities
    const inputQty = (typeof row['Qty.'] === 'number') ? row['Qty.'] : parseFloat(row['Qty.'] || '0');
    if (inputQty > 0) {
      total_input_quantity += inputQty; // Update Global Total
      
      const inName = row['Item Name'];
      if (inName) {
        process_object.input_item_names[inName] = (process_object.input_item_names[inName] || 0) + inputQty;
      }
      
      const inBatch = row['Batch No.'];
      if (inBatch) {
        const batchStr = String(inBatch).toUpperCase();
        if (!process_object.input_batches[inBatch]) {
          // Dynamically fetch the strategy from the stock map, defaulting to UNDEFINED
          process_object.input_batches[inBatch] = { 
            strategy: stockStrategyMap.get(batchStr) || 'UNDEFINED', 
            quantity: 0 
          };
        }
        process_object.input_batches[inBatch].quantity += inputQty;
      }
    }

    // 4. Process Output Quantities
    const outputQty = (typeof row['Qty._1'] === 'number') ? row['Qty._1'] : parseFloat(row['Qty._1'] || '0');
    if (outputQty > 0) {
      total_output_quantity += outputQty; // Update Global Total
      
      const outName = row['Item Name_1'];
      if (outName) {
        process_object.output_item_names[outName] = (process_object.output_item_names[outName] || 0) + outputQty;
      }
      
      const outBatch = row['Batch No._1'];
      if (outBatch) {
        const batchStr = String(outBatch).toUpperCase();
        if (!process_object.output_batches[outBatch]) {
          // Dynamically fetch the strategy from the stock map, defaulting to UNDEFINED
          process_object.output_batches[outBatch] = { 
            strategy: stockStrategyMap.get(batchStr) || 'UNDEFINED', 
            quantity: 0 
          };
        }
        process_object.output_batches[outBatch].quantity += outputQty;
      }
    }
  }

  // Convert the Map values back to a standard array before returning
  return {
    processes: Array.from(processMap.values()),
    total_input_quantity,
    total_output_quantity,
    total_milling_loss,
    total_processing_loss
  };
}

/**
 * Assembles the final StockSummary object by fetching the opening balance
 * and combining all provided metrics.
 * @param processSummary The summary object from getProcessDetails
 * @param outbound_weight Total outbound weight
 * @param inbound_weight Total inbound weight (from STI processing)
 * @param adjustment_weight Total stock adjustment weight
 * @param xbs_closing The closing stock from the XBS file
 * @returns Promise<void> - This function will log the object.
 */
export async function assembleStockSummary(
  targetDate: Date,
  processSummary: ProcessSummary,
  outbound_weight: number,
  inbound_weight: number,
  adjustment_weight: number,
  xbs_closing: number,
): Promise<number> {

  console.log("[SUMMARY] Assembling daily stock summary...");

  // --- 1. Get total_opening_quantity ---
  let total_opening_quantity = 0;
  // Format the date for the DB query
  const summaryDateString = formatDateAsLocal_YYYYMMDD(targetDate);
  try {
    // This query fetches the closing stock of the DAY BEFORE the targetDate
    const openingQtyResult = await query<RowDataPacket[]>({
      query: `SELECT total_xbs_closing_stock 
              FROM daily_stock_summaries 
              WHERE date < ?
              ORDER BY date DESC 
              LIMIT 1`,
      values: [summaryDateString] // Use the formatted target date
    });

    if (openingQtyResult!=undefined && openingQtyResult.length > 0) {
      total_opening_quantity = parseSafeFloat(openingQtyResult[0].total_xbs_closing_stock);
      console.log(`[SUMMARY] Fetched opening quantity: ${total_opening_quantity}`);
    } else {
      console.warn("[SUMMARY] No previous summary found. Defaulting opening quantity to 0.");
    }
  } catch (e) {
     console.error("[SUMMARY] Error fetching opening quantity:", e);
     console.warn("[SUMMARY] Defaulting opening quantity to 0.");
  }

  // --- 2. Create the summary object ---
  // This object's keys are shaped to match your DB table schema
  const summaryData = {
    date: summaryDateString,
    total_opening_qty: total_opening_quantity,
    total_to_processing_qty: processSummary.total_input_quantity,
    total_from_processing_qty: processSummary.total_output_quantity,
    total_inbound_qty: inbound_weight,
    total_outbound_qty: outbound_weight,
    total_stock_adjustment_qty: adjustment_weight,
    total_xbs_closing_stock: xbs_closing,
    total_regrade_discrepancy: 0 ,
    total_loss_gain_qty: processSummary.total_processing_loss,
    total_milling_loss_qty: processSummary.total_milling_loss,
    
  };

  // --- 3. Save the object to the database ---
  // Use INSERT ... ON DUPLICATE KEY UPDATE to make this operation idempotent
  const dbInsertQuery = `
    INSERT INTO daily_stock_summaries (
      date, total_opening_qty, total_to_processing_qty, total_from_processing_qty,
      total_loss_gain_qty, total_inbound_qty, total_outbound_qty, 
      total_stock_adjustment_qty, total_xbs_closing_stock, total_regrade_discrepancy, total_milling_loss_qty
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      date = VALUES(date),
      total_opening_qty = VALUES(total_opening_qty),
      total_to_processing_qty = VALUES(total_to_processing_qty),
      total_from_processing_qty = VALUES(total_from_processing_qty),
      total_loss_gain_qty = VALUES(total_loss_gain_qty),
      total_inbound_qty = VALUES(total_inbound_qty),
      total_outbound_qty = VALUES(total_outbound_qty),
      total_stock_adjustment_qty = VALUES(total_stock_adjustment_qty),
      total_xbs_closing_stock = VALUES(total_xbs_closing_stock),
      total_regrade_discrepancy = VALUES(total_regrade_discrepancy),
      total_milling_loss_qty =  VALUES(total_milling_loss_qty)
  `;
  
  const dbValues = [
    summaryData.date,
    summaryData.total_opening_qty,
    summaryData.total_to_processing_qty,
    summaryData.total_from_processing_qty,
    summaryData.total_loss_gain_qty,
    summaryData.total_inbound_qty,
    summaryData.total_outbound_qty,
    summaryData.total_stock_adjustment_qty,
    summaryData.total_xbs_closing_stock,
    summaryData.total_regrade_discrepancy,
    summaryData.total_milling_loss_qty,
  ];

  try {
    console.log(`[SUMMARY] Inserting/Updating summary for date: ${summaryData.date}`);
    const result = await query<ResultSetHeader>({
      query: dbInsertQuery,
      values: dbValues
    });

    // result.insertId will be 0 on an UPDATE, 
    // but if it's an INSERT, it will be the new ID.
    // If it was an update, we need to get the ID.
    if (result!=undefined && result.insertId > 0) {
      console.log(`[SUMMARY] Successfully INSERTED summary. New ID: ${result.insertId}`);
      return result.insertId;
    } else {
      console.log(`[SUMMARY] Successfully UPDATED summary for date: ${summaryData.date}.`);
      // If it was an update, fetch the ID for that date
      const idResult = await query<RowDataPacket[]>({
        query: `SELECT id FROM daily_stock_summaries WHERE date = ?`,
        values: [summaryData.date]
      });
      const returnedId = idResult && idResult.length > 0 ? idResult[0].id : 0;
      console.log(`[SUMMARY] Returning existing ID: ${returnedId}`);
      return returnedId;
    }

  } catch (error) {
    console.error("[SUMMARY] Error saving summary to database:", error);
    throw error;
  }
}


export async function initialize_grade_strategy_activity_records(
  current_stock_summary: StockData,
  summary_id: number,
  targetDate: Date
): Promise<InitializedActivityRecords> {

  console.log("[INIT] Initializing grade and strategy activity records...");
  const new_grade_activity: DailyGradeActivity[] = [];
  const new_strategy_activity: DailyStrategyActivity[] = [];

  const summaryDateString = formatDateAsLocal_YYYYMMDD(targetDate);

  // --- 1. Process Grades ---
  console.log("current stock summary");
  console.log(current_stock_summary);
  for (const [grade, closing_balance] of Object.entries(current_stock_summary.grades_closing_balances)) {
    
    let opening_qty = 0;
    try {
      // Get the most recent xbs_closing_stock for this grade
      const prevStockResult = await query<RowDataPacket[]>({
        query: `SELECT xbs_closing_stock FROM daily_grade_activities WHERE grade = ? ORDER BY date DESC LIMIT 1`,
        values: [grade]
      });

      if (prevStockResult!=undefined && prevStockResult.length > 0) {
        opening_qty = parseSafeFloat(prevStockResult[0].xbs_closing_stock);
      }
    } catch (e) {
      console.error(`[INIT] Error fetching opening qty for grade ${grade}:`, e);
      // Continue with opening_qty = 0
    }

    new_grade_activity.push({
      summary_id: summary_id,
      date: summaryDateString,
      grade: grade,
      opening_qty: opening_qty,
      xbs_closing_stock: closing_balance,
      to_processing_qty: 0,
      from_processing_qty: 0,
      loss_gain_qty: 0,
      inbound_qty: 0,
      outbound_qty: 0,
      stock_adjustment_qty: 0,
      regrade_discrepancy: 0
    });
  }
  console.log(`[INIT] Initialized ${new_grade_activity.length} grade records.`);

  // --- 2. Process Strategies ---
  console.log("[INIT] Processing strategies_closing_balances...");
  for (const [strategy, closing_balance] of Object.entries(current_stock_summary.strategies_closing_balances)) {
    
    let opening_qty = 0;
    try {
      // Get the most recent xbs_closing_stock for this strategy
      const prevStockResult = await query<RowDataPacket[]>({
        query: `SELECT xbs_closing_stock 
                FROM daily_strategy_activities 
                WHERE strategy = ? 
                ORDER BY date DESC 
                LIMIT 1`,
        values: [strategy.toUpperCase()]
      });

      if (prevStockResult!= undefined && prevStockResult.length > 0) {
        opening_qty = parseSafeFloat(prevStockResult[0].xbs_closing_stock);
      }
    } catch (e) {
      console.error(`[INIT] Error fetching opening qty for strategy ${strategy}:`, e);
      // Continue with opening_qty = 0
    }

    new_strategy_activity.push({
      summary_id: summary_id,
      date: summaryDateString,
      strategy: strategy.toUpperCase(),
      opening_qty: opening_qty,
      xbs_closing_stock: closing_balance,
      // Set all other activity fields to 0 per your instructions
      to_processing_qty: 0,
      from_processing_qty: 0,
      loss_gain_qty: 0,
      inbound_qty: 0,
      outbound_qty: 0,
      stock_adjustment_qty: 0,
      regrade_discrepancy: 0
    });
  }
  console.log(`[INIT] Initialized ${new_strategy_activity.length} strategy records.`);

  // --- 3. Return the two lists ---
  return {
    new_grade_activity,
    new_strategy_activity
  };
}


export async function debit_credit_processing(
  new_activity_list: InitializedActivityRecords,
  summary_id: number,
  processing_summary_object: ProcessSummary,
  targetDate: Date 
): Promise<InitializedActivityRecords> { 

  // --- FIX: Extract the 'processes' array from the input object ---
  const processing_summaries = processing_summary_object.processes;
  // ---

  if (!processing_summaries || typeof processing_summaries.length !== 'number') {
      return new_activity_list; 
  }
  
  // --- Main loop for each process ---
  for (const process_object of processing_summaries) { 
      
      // --- EARLY EXIT OPTIMIZATION ---
      // Time Efficiency: Check this immediately to skip unnecessary object iteration,
      // math reductions, and DB queries if the data doesn't meet requirements.
      if (
          !process_object.processing_date || 
          !process_object.output_batches || 
          Object.keys(process_object.output_batches).length === 0
      ) {
          continue;
      }
      
      // --- 1. Calculate parent process totals ---
      const total_process_input_qty = Object.values(process_object.input_batches || {}).reduce((acc: any, batch: any) => acc + batch.quantity, 0);
      const total_process_output_qty = Object.values(process_object.output_batches).reduce((acc: any, batch: any) => acc + batch.quantity, 0);
      
      const milling_loss = parseSafeFloat(process_object.milling_loss);
      const processing_loss = parseSafeFloat(process_object.processing_loss);
      const total_process_loss = milling_loss + processing_loss; 

      const d = new Date(process_object.processing_date);
      d.setTime(d.getTime() + (12 * 60 * 60 * 1000));
      const safeProcessDate = formatDateAsLocal_YYYYMMDD(d);

      // --- Instructed Date: sourced from the "Issue Date" column of the first row per Process No. (see getProcessDetails) ---
      let safeInstructedDate: string | null = null;
      const rawInstructedDate = process_object.instructed_date;
      
      if (rawInstructedDate) {
          const dIssue = new Date(rawInstructedDate);
          dIssue.setTime(dIssue.getTime() + (12 * 60 * 60 * 1000));
          safeInstructedDate = formatDateAsLocal_YYYYMMDD(dIssue);
      }
      // -----------------------------------------------

      // --- 2. Create the parent 'daily_processes' row (INSERT IGNORE) ---
      // Added 'instructed_date' into the INSERT statement
      const processInsertQuery = `
        INSERT IGNORE INTO daily_processes (
          summary_id, processing_date, instructed_date, process_type, process_number,
          input_qty, output_qty, milling_loss, processing_loss_gain_qty,
          input_value, output_value, pnl, trade_variables_updated
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, FALSE)
      `;
      
      let new_process_id: number = 0;

      const insertValues = [
        summary_id,
        safeProcessDate, 
        safeInstructedDate, // <-- NEW field added to the values array
        process_object.process_type,
        process_object.process_number,
        total_process_input_qty,
        total_process_output_qty,
        milling_loss,
        processing_loss
      ];

      try {
        const result = await query<ResultSetHeader>({
          query: processInsertQuery,
          values: insertValues,
        });
        
        // OPTIMIZATION: If affectedRows is 0, the process already exists. Skip entirely.
        if (result && result.affectedRows === 0) {
            continue; // Instantly skips the Grade and Strategy logic below
        }
        
        if (result && result.insertId) {
            new_process_id = result.insertId;
            console.log(`  -> Process row (ID: ${new_process_id}) CREATED.`);
        }

      } catch (error) {
        continue; 
      }
      
      if (new_process_id === 0) {
          continue;
      }

      // --- 3. Grade Logic ---
      const grade_processing_rows_to_insert = [];

      const all_grades_in_process = new Set([
          ...Object.keys(process_object.input_item_names || {}),
          ...Object.keys(process_object.output_item_names || {})
      ]);


      for (const grade of all_grades_in_process) {
          
          const activity_grade = new_activity_list.new_grade_activity.find(g => g.grade === grade);

          if (!activity_grade) {
              console.warn(`  -> Grade '${grade}' found in process but not in closing stock summary. Skipping.`);
              continue;
          }

          const grade_input_qty = (process_object.input_item_names && process_object.input_item_names[grade]) ? process_object.input_item_names[grade] : 0;
          const grade_output_qty = (process_object.output_item_names && process_object.output_item_names[grade]) ? process_object.output_item_names[grade] : 0;
          
          let grade_allocated_loss = 0;
          if (total_process_input_qty > 0 && grade_input_qty > 0) { 
              grade_allocated_loss = (grade_input_qty / total_process_input_qty) * total_process_loss;
          }
          
          activity_grade.to_processing_qty += grade_input_qty;
          activity_grade.from_processing_qty += grade_output_qty;
          activity_grade.loss_gain_qty += grade_allocated_loss;

          const newGradeProcessRow = [
              new_process_id,
              grade,
              grade_input_qty,
              grade_output_qty,
              grade_allocated_loss
          ];
          grade_processing_rows_to_insert.push(newGradeProcessRow);
      }
      
      // 7. Batch insert grade rows
      if (grade_processing_rows_to_insert.length > 0) {
          try {
              const gradeInsertQuery = `
                  INSERT INTO daily_grade_processing (
                      process_id, grade, input_qty, output_qty, processing_loss_gain_qty
                  ) VALUES ?
              `;
              await query<ResultSetHeader>({
                  query: gradeInsertQuery,
                  values: [grade_processing_rows_to_insert] 
              });
              console.log(`  -> Inserted ${grade_processing_rows_to_insert.length} 'daily_grade_processing' rows.`);
          } catch (error) {
              console.error(`[DEBIT/CREDIT] Failed to batch insert 'daily_grade_processing' rows for process ID ${new_process_id}.`, error);
          }
      }

      // --- 8. Strategy Logic ---
      const strategy_processing_rows_to_insert = [];
      
      const all_batch_numbers = new Set([
          ...Object.keys(process_object.input_batches || {}),
          ...Object.keys(process_object.output_batches)
      ]);

      for (const batch_number of all_batch_numbers) {
          const input_details = process_object.input_batches ? process_object.input_batches[batch_number] : null;
          const output_details = process_object.output_batches[batch_number];

          const batch_input_qty = input_details?.quantity || 0;
          const batch_output_qty = output_details?.quantity || 0;
          
          const strategy = input_details?.strategy || output_details?.strategy || 'UNDEFINED';

          let activity_strategy = new_activity_list.new_strategy_activity.find(s => s.strategy === strategy);

          if (!activity_strategy) {
              console.warn(`  -> Strategy '${strategy}' for batch '${batch_number}' not found. Creating a new activity record for it...`);
              
              const safeSummaryDate = new Date(targetDate);
              safeSummaryDate.setTime(safeSummaryDate.getTime() + (12 * 60 * 60 * 1000));
              const summaryDateString = formatDateAsLocal_YYYYMMDD(safeSummaryDate);

              activity_strategy = {
                  summary_id: summary_id,
                  date: summaryDateString,
                  strategy: strategy,
                  opening_qty: 0, 
                  xbs_closing_stock: 0, 
                  to_processing_qty: 0,
                  from_processing_qty: 0,
                  loss_gain_qty: 0,
                  inbound_qty: 0,
                  outbound_qty: 0,
                  stock_adjustment_qty: 0,
                  regrade_discrepancy: 0
              };
              new_activity_list.new_strategy_activity.push(activity_strategy);
          }

          let batch_allocated_loss = 0;
          if (total_process_input_qty > 0 && batch_input_qty > 0) { 
              batch_allocated_loss = (batch_input_qty / total_process_input_qty) * total_process_loss;
          }

          activity_strategy.to_processing_qty += batch_input_qty;
          activity_strategy.from_processing_qty += batch_output_qty;
          activity_strategy.loss_gain_qty += batch_allocated_loss;

          const newStrategyProcessRow = [
              new_process_id,
              strategy.toUpperCase(),
              batch_number,
              batch_input_qty,
              batch_output_qty,
              batch_allocated_loss
          ];
          strategy_processing_rows_to_insert.push(newStrategyProcessRow);
      }

      // 9. Batch insert all strategy rows
      if (strategy_processing_rows_to_insert.length > 0) {
          try {
              const strategyInsertQuery = `
                  INSERT INTO daily_strategy_processing (
                      process_id, strategy, batch_number, input_qty, output_qty, processing_loss_gain_qty
                  ) VALUES ?
              `;
              await query<ResultSetHeader>({
                  query: strategyInsertQuery,
                  values: [strategy_processing_rows_to_insert] 
              });
              console.log(`  -> Inserted ${strategy_processing_rows_to_insert.length} 'daily_strategy_processing' rows.`);
          } catch (error) {
              console.error(`[DEBIT/CREDIT] Failed to batch insert 'daily_strategy_processing' rows for process ID ${new_process_id}.`, error);
          }
      }
  }

  // --- 10. Sweepings Cleanup ---
  // After all processes for this run have been inserted, sweep the whole table for
  // BA- batches that were left with strategy = 'UNDEFINED' and normalize them to SWEEPINGS.
  try {
      interface SweepingsBatchRow extends RowDataPacket {
          id: number;
          batch_number: string;
      }

      const baSweepingsBatches = await query<SweepingsBatchRow[]>({
          query: `SELECT id, batch_number FROM daily_strategy_processing WHERE strategy = 'UNDEFINED' AND batch_number LIKE 'BA-%'`,
      });

      if (baSweepingsBatches && baSweepingsBatches.length > 0) {
          console.log(`[DEBIT/CREDIT] Found ${baSweepingsBatches.length} BA- batch(es) with UNDEFINED strategy:`,
              baSweepingsBatches.map(b => ({ id: b.id, batch_number: b.batch_number })));

          const result = await query<ResultSetHeader>({
              query: `UPDATE daily_strategy_processing
                      SET strategy = 'SWEEPINGS', input_hedge_level_usc_lb = 0, input_cost_usd_50 = 0, input_differential = 0
                      WHERE strategy = 'UNDEFINED' AND batch_number LIKE 'BA-%'`,
          });

          console.log(`[DEBIT/CREDIT] Updated ${result?.affectedRows ?? 0} BA- batch(es) to SWEEPINGS.`);
      }
  } catch (error) {
      console.error(`[DEBIT/CREDIT] Failed to update BA- SWEEPINGS batches.`, error);
  }

  return new_activity_list;
}

/**
 * Returns the week string ("YYYY-Www") for a date, for weeks that run Monday-Saturday (not the
 * standard ISO Monday-Sunday) — matches weekly_process_summary.calendar_week's format (e.g.
 * '2026-W42'). Sunday is treated as belonging to the following week (the one starting next Monday),
 * since it falls outside the Monday-Saturday work week.
 */
function getISOWeekString(input: Date | string): string {
  const base = input instanceof Date ? input : new Date(input);
  // Normalize to UTC midnight so DST / local-timezone boundaries can't shift which week a date lands in.
  const date = new Date(Date.UTC(base.getFullYear(), base.getMonth(), base.getDate()));
  if (date.getUTCDay() === 0) {
    // Sunday -> roll forward onto next Monday before computing the week number.
    date.setUTCDate(date.getUTCDate() + 1);
  }
  const dayNum = date.getUTCDay() || 7; // Monday=1 ... Saturday=6 (never 7/Sunday after the roll-forward above)
  // Week-numbering still anchors on the Thursday of the (now Mon-Sat-only) week, same as ISO 8601.
  date.setUTCDate(date.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((date.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

/**
 * Converts an Excel/JSON date value to a local 'YYYY-MM-DD' string (null if missing/invalid).
 * Nudged +12h first, same as the rest of this file, so the UTC-midnight anchoring of parsed
 * Excel dates can't roll the calendar day back in timezones behind UTC.
 */
function toLocalDateString(value: Date | string | number | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null;
  let d: Date | null = null;
  if (value instanceof Date) {
    d = new Date(value.getTime());
  } else if (typeof value === 'number') {
    // Excel serial date (1900 date system) -> UTC midnight, same anchoring cellDates gives
    d = new Date(Math.round((value - 25569) * 86400 * 1000));
  } else {
    const s = String(value).trim();
    const dayFirst = s.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})$/); // 26/10/2026 -> day first
    if (dayFirst) {
      d = new Date(Date.UTC(Number(dayFirst[3]), Number(dayFirst[2]) - 1, Number(dayFirst[1])));
    } else {
      d = new Date(s);
    }
  }
  if (!d || isNaN(d.getTime())) return null;
  d.setTime(d.getTime() + (12 * 60 * 60 * 1000));
  return formatDateForMySQL(d);
}

/**
 * Rebuilds weekly_process_summary for LAST WEEK (the last full Monday-Sunday before today; if
 * today is a Sunday, the week ending today) from the uploaded Processing Analysis data:
 *  1. last_week_activity = Process No. of every process whose Receipt Date is in that week.
 *  2. issued_last_week   = Process No. of every process whose Process Date is in that week.
 *  3. Every process in issued_last_week that isn't already in last_week_activity is added to it.
 *  4. For the processes in last_week_activity, grouped by process type:
 *       input_weight  = sum of all their input quantities
 *       output_weight = sum of all their output quantities, whether or not the process is complete
 *       processing_loss = input - output over the COMPLETE processes only (received AND with output)
 * The week is labelled with the ISO week of that Monday. That week's rows are replaced on every
 * upload; other weeks' rows are left alone, so weekly_process_summary keeps one set of rows per week.
 */
export async function updateWeeklyProcessSummary(processSummary: ProcessSummary): Promise<void> {
  try {
    const processes = (processSummary.processes || []).filter(p => p.process_number !== undefined && p.process_number !== null);
    if (processes.length === 0) {
      console.log("[Weekly Summary] No processes in this batch — skipping.");
      return;
    }

    // --- Last full Monday-Sunday window ---
    const today = new Date();
    const windowEnd = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    windowEnd.setDate(windowEnd.getDate() - (windowEnd.getDay() === 0 ? 0 : windowEnd.getDay())); // back to the Sunday on/before today
    const windowStart = new Date(windowEnd);
    windowStart.setDate(windowStart.getDate() - 6);
    const startStr = formatDateForMySQL(windowStart);
    const endStr = formatDateForMySQL(windowEnd);
    const calendarWeek = getISOWeekString(windowStart);
    const inWindow = (dateStr: string | null) => dateStr !== null && dateStr >= startStr && dateStr <= endStr;

    // --- Steps 1-3: build the process lists ---
    const last_week_activity: string[] = [];
    const issued_last_week: string[] = [];
    const unparseableProcessDates: string[] = [];
    for (const p of processes) {
      const num = String(p.process_number);
      if (inWindow(toLocalDateString(p.processing_date))) last_week_activity.push(num);   // Receipt Date
      const processDateStr = toLocalDateString(p.process_date);                            // Process Date
      if (inWindow(processDateStr)) issued_last_week.push(num);
      else if (processDateStr === null && p.process_date) unparseableProcessDates.push(`${num} ("${String(p.process_date)}")`);
    }
    if (unparseableProcessDates.length > 0) {
      console.warn(`[Weekly Summary] ${unparseableProcessDates.length} process(es) have a Process Date that couldn't be read as a date and were ignored: ${unparseableProcessDates.slice(0, 10).join(', ')}${unparseableProcessDates.length > 10 ? ', ...' : ''}`);
    }
    const alreadyInActivity = new Set(last_week_activity);
    const addedFromIssued: string[] = [];
    for (const num of issued_last_week) {
      if (!alreadyInActivity.has(num)) {
        last_week_activity.push(num);
        alreadyInActivity.add(num);
        addedFromIssued.push(num);
      }
    }

    if (last_week_activity.length === 0) {
      console.log(`[Weekly Summary] No processes dated ${startStr} to ${endStr} in this batch — leaving ${calendarWeek} untouched.`);
      return;
    }

    // --- Step 4: group by process type and sum input / output ---
    const activitySet = new Set(last_week_activity);
    // input/output cover every process in last_week_activity; completeInput/completeOutput cover only the
    // complete ones (received AND with output), and are what loss/gain is calculated from.
    const byType = new Map<string, { input: number; output: number; completeInput: number; completeOutput: number }>();
    for (const p of processes) {
      if (!activitySet.has(String(p.process_number))) continue;
      const type = p.process_type || 'N/A';
      const totals = byType.get(type) ?? { input: 0, output: 0, completeInput: 0, completeOutput: 0 };
      // Input/output are summed two ways (by item name and by batch); a row with a blank Item Name or a blank
      // Batch No. only shows up in one of them, so take the larger so no quantity is dropped.
      const input = Math.max(
        Object.values(p.input_item_names || {}).reduce((s, q) => s + parseSafeFloat(q), 0),
        Object.values(p.input_batches || {}).reduce((s, b) => s + parseSafeFloat(b?.quantity), 0)
      );
      const output = Math.max(
        Object.values(p.output_item_names || {}).reduce((s, q) => s + parseSafeFloat(q), 0),
        Object.values(p.output_batches || {}).reduce((s, b) => s + parseSafeFloat(b?.quantity), 0)
      );
      totals.input += input;
      totals.output += output;
      if (toLocalDateString(p.processing_date) !== null && output > 0) {
        totals.completeInput += input;
        totals.completeOutput += output;
      }
      byType.set(type, totals);
    }

    const insertValues = Array.from(byType.entries()).map(([type, t]) => [calendarWeek, type, t.input, t.output, t.completeInput - t.completeOutput]);

    // The whole week is recomputed, so clear it first (drops process types that no longer have activity).
    await query<ResultSetHeader>({ query: `DELETE FROM weekly_process_summary WHERE calendar_week = ?`, values: [calendarWeek] });
    await query<ResultSetHeader>({
      query: `
        INSERT INTO weekly_process_summary (calendar_week, process_type, input_weight, output_weight, processing_loss)
        VALUES ?
      `,
      values: [insertValues],
    });

    console.log(`[Weekly Summary] ${calendarWeek} (${startStr} to ${endStr}): ${last_week_activity.length} process(es) (${issued_last_week.length} by Process Date, ${addedFromIssued.length} of them not yet received), ${insertValues.length} process type row(s).`);
  } catch (error) {
    // Never let this secondary aggregation break the main upload pipeline.
    console.error("[Weekly Summary] Failed to update weekly_process_summary:", error);
  }
}

export async function update_daily_summary(
    summary_id: number,
    processSummary: ProcessSummary,
    outbound_weight: number,
    inbound_weight: number,
    adjustment_weight: number,
    xbs_closing: number,
    wip_qty: number,
    b4p_qty: number
): Promise<ResultSetHeader | undefined> {

    console.log(`Updating summary ${summary_id} with WIP: ${wip_qty}, B4P: ${b4p_qty}`);

    const updateQuery = `
        UPDATE daily_stock_summaries
        SET
            total_to_processing_qty = ?,
            total_from_processing_qty = ?,
            total_loss_gain_qty = ?,
            total_inbound_qty = ?,
            total_outbound_qty = ?,
            total_stock_adjustment_qty = ?,
            total_xbs_closing_stock = ?,
            total_regrade_discrepancy = 0,
            total_milling_loss_qty = ?,
            total_wip_qty = ?,
            total_b4p_qty = ?
        WHERE
            id = ?
    `;

    const dbValues = [
        processSummary.total_input_quantity,
        processSummary.total_output_quantity,
        processSummary.total_processing_loss,
        inbound_weight,
        outbound_weight,
        adjustment_weight,
        xbs_closing,
        processSummary.total_milling_loss,
        wip_qty,
        b4p_qty,
        summary_id
    ];

    try {
        const result = await query<ResultSetHeader>({
            query: updateQuery,
            values: dbValues
        });

        if (result) {
          console.log(`[UPDATE SUMMARY] Successfully updated summary ID: ${summary_id}. Rows affected: ${result.affectedRows}`);
          return result;
        }
        return;

    } catch (error) {
        console.error(`[UPDATE SUMMARY] Error updating summary ID: ${summary_id}:`, error);
        throw error;
    }
}

const TARGET_STRATEGY_SHEET = "Test Details Summary Report";

// --- INTERFACES ---

/**
 * Interface for the Excel row structure used for strategy lookup
 */
interface TestDetailsStrategyRow {
    'Batch No.': string | undefined;
    'POSITION STRATEGY ALLOCATION': string | undefined | null; 
    [key: string]: any;
}

/**
 * Structure for the batched update job
 */
interface UpdateJob {
    id: number;
    batch_number: string;
    strategy: string;
    strategyColumn: string;
    tableName: string;
}

/**
 * Performs updates for a single target table by querying records with UNDEFINED strategy
 * and looking up the batch_number against the raw Excel rows array.
 */
async function performStrategyUpdates(
    tableName: string, 
    strategyColumn: string, 
    batchNumberColumn: string,
    excelRows: TestDetailsStrategyRow[]
): Promise<void> {
    console.log(`[SYNC] Updating table: ${tableName}`);

    // Fetch all records with UNDEFINED strategy
    const undefinedRecords = await query<RowDataPacket[]>({
        query: `
            SELECT id, ${batchNumberColumn} as batch_number
            FROM ${tableName}
            WHERE ${strategyColumn} = 'UNDEFINED'
        `,
    });

    if (!undefinedRecords || undefinedRecords.length === 0) {
        console.log(`[SYNC] No UNDEFINED strategies found in ${tableName}.`);
        return;
    }
    
    console.log(`[SYNC] Found ${undefinedRecords.length} records in ${tableName} with 'UNDEFINED' strategy.`);


    const updateJobs: UpdateJob[] = [];
    
    for (const dbRecord of undefinedRecords) {
        // FIX: Robust batch number comparison (trim, uppercase)
        const dbBatchNumber = (dbRecord.batch_number as string)?.toUpperCase().trim(); 
        
        // --- Direct Array Lookup (O(N) operation per DB record) ---
        const matchingExcelRow = excelRows.find(
            row => row['Batch No.']?.toString().toUpperCase().trim() === dbBatchNumber
        );
        
        if (matchingExcelRow) {
            const rawStrategy = matchingExcelRow['POSITION STRATEGY ALLOCATION']?.toString();
            const newStrategy = rawStrategy ? rawStrategy.trim() : null; 
            
            if (newStrategy) {
                // Prepare job for batch execution
                updateJobs.push({ 
                    id: dbRecord.id, 
                    batch_number: dbRecord.batch_number,
                    strategy: newStrategy.toUpperCase(),
                    strategyColumn: strategyColumn,
                    tableName: tableName,
                });
            }
        }
    }

    if (updateJobs.length > 0) {
        console.log(`[SYNC] Found ${updateJobs.length} potential updates for ${tableName}. Starting batch updates...`);
        
        // --- Execute Updates Individually with Detailed Logging ---
        
        const updatePromises = updateJobs.map(job =>
            query<ResultSetHeader>({
                query: `
                    UPDATE ${job.tableName}
                    SET ${job.strategyColumn} = ?
                    WHERE id = ?
                `,
                values: [job.strategy, job.id],
            })
            .then((result) => ({ status: 'fulfilled', job, result }))
            .catch((error) => ({ status: 'rejected', job, error }))
        );
        
        // Use Promise.allSettled to ensure all updates complete (or fail) independently
        const results = await Promise.allSettled(updatePromises);

        let successfulUpdates = 0;
        let failedUpdates = 0;

        results.forEach(result => {
            if (result.status === 'fulfilled') {
                const job = (result.value as any).job;
                const affectedRows = (result.value as any).result?.affectedRows || 0;
                
                if (affectedRows > 0) {
                    successfulUpdates++;
                    console.log(`[SUCCESS] ${job.tableName} ID: ${job.id} (Batch: ${job.batch_number}) updated to ${job.strategy}.`);
                } else {
                    failedUpdates++;
                    console.log(`[FAILURE] ${job.tableName} ID: ${job.id} (Batch: ${job.batch_number}): Update query ran but affected 0 rows (Record may have been simultaneously updated or ID was invalid).`);
                }

            } else if (result.status === 'rejected') {
                failedUpdates++;
                const job = (result.reason as any).job; // Assuming the catch handler attached the job object
                const errorMessage = (result.reason as Error).message || JSON.stringify(result.reason);
                console.error(`[CRITICAL FAILED] ${job.tableName} ID: ${job.id} (Batch: ${job.batch_number}): Database Error: ${errorMessage}`);
            }
        });

        console.log(`[SUMMARY] ${tableName} updates finished. Successful: ${successfulUpdates}, Failed: ${failedUpdates}.`);
    } else {
        console.log(`[SYNC] No matching batches found in the Excel file for UNDEFINED strategies in ${tableName}.`);
    }
}

export async function getDailySummaryId(): Promise<number> {
  // Optimized: Selects only the 'id' column and stops scanning after finding 1 match
  const sql = `SELECT id FROM daily_stock_summaries WHERE date = CURDATE() LIMIT 1`;

  const rows = await query<RowDataPacket[]>({ query: sql });

  // Returns the id if the row exists, otherwise returns 0
  return rows?.[0]?.id || 0;
}



export async function deleteDailySummary(id: number): Promise<boolean> {
  // Optimized: directly deletes by ID and checks affectedRows to confirm deletion
  const sql = `DELETE FROM daily_stock_summaries WHERE id = ?`;
  
  const result = await query<ResultSetHeader>({ 
    query: sql, 
    values: [id] 
  });

  // Returns true if a row was actually deleted
  return result ? result.affectedRows > 0 : false;
}

/**
 * Reads a single Test Details Summary file, loads data into an array (dataframe), 
 * and updates 'UNDEFINED' strategies across database tables using a direct array lookup.
 * @param excelFile The single File object containing the batch strategies (Excel or CSV).
 */
export async function updateUndefinedStrategies(excelFile: File | null | undefined): Promise<void> {
    console.log(`[SYNC] Starting to update undefined strategies using single file lookup...`);

    let excelRows: TestDetailsStrategyRow[] = [];
    
    if (!excelFile) {
        console.log('[SYNC] No Excel file provided. Skipping strategy update.');
        return; 
    }

    // Since the header is always on row 1, we explicitly set the range to 0.
    const range = 0; 
    console.log(`[SYNC] Reading file: ${excelFile.name} and looking for sheet: ${TARGET_STRATEGY_SHEET} (Header on Row ${range + 1})`);

    try {
        const buffer = await excelFile.arrayBuffer();
        const workbook = XLSX.read(buffer, { type: 'buffer' });

        for (const sheetName of workbook.SheetNames) {
            if (sheetName !== TARGET_STRATEGY_SHEET) {
                continue; 
            }
            
            const worksheet = workbook.Sheets[sheetName];
            if (!worksheet) continue;

            let rows: TestDetailsStrategyRow[] = [];
            // Use the specified range: 0 (Row 1 header)
            rows = XLSX.utils.sheet_to_json<TestDetailsStrategyRow>(worksheet, { range: range }); 
            
            // --- LOGGING: Column Names and First 5 Rows ---
            if (rows.length > 0) {
                // Get column names (keys of the first object)
                const columnNames = Object.keys(rows[0]);
                console.log(`[SYNC] Successfully parsed data. Columns found (${columnNames.length}): ${columnNames.join(', ')}`);
                
                // Log the first 5 rows for inspection
                const firstFiveRows = rows.slice(0, 5);
                console.log(`[SYNC] First 5 data rows (using range: ${range}):`);
                firstFiveRows.forEach((row, index) => {
                    console.log(`[SYNC] Row ${index + 1}: ${JSON.stringify(row)}`);
                });
            }
            // ---------------------------------------------
            
            // Only data from the target sheet is pushed
            excelRows.push(...rows);
        }
        
        if (excelRows.length > 0) {
            console.log(`[SYNC] Successfully loaded ${excelRows.length} rows from sheet: ${TARGET_STRATEGY_SHEET}`);
        } else {
            console.log(`[SYNC] Sheet '${TARGET_STRATEGY_SHEET}' found, but no data rows were loaded. Check if the sheet is empty or if the TARGET_STRATEGY_SHEET variable is correct.`);
        }
    } catch (error) {
        console.error(`[SYNC] Failed to read or parse file ${excelFile.name}:`, error);
        return; // Exit if file reading fails
    }
    
    if (excelRows.length === 0) {
        console.log('[SYNC] No valid data loaded from the file. No database updates performed.');
        return;
    }

    // --- 2. Update Database Tables using the excelRows array (dataframe) ---

    await performStrategyUpdates(
        'daily_outbounds', 
        'dispatched_strategy', 
        'batch_number', 
        excelRows
    );

    await performStrategyUpdates(
        'daily_strategy_processing', 
        'strategy', 
        'batch_number', 
        excelRows
    );

    await performStrategyUpdates(
        'instructed_batches', 
        'strategy', 
        'batch_number', 
        excelRows
    );

    await performStrategyUpdates(
        'stock_adjustment', 
        'strategy', 
        'batch_number', 
        excelRows
    );

    console.log('[SYNC] Finished updating all tables.');
}
/**
 * Calculates all daily stock movements for new grade activities based on transaction tables,
 * determines opening and closing stock, calculates discrepancy, and saves the final records.
 *
 * @param new_activities The initialized activity records containing the list of grades to calculate.
 * @param stocksdata The stocks data including the current xbs_closing_stock values.
 * @param summary_id The ID linking the activities to the parent daily summary.
 */
export async function update_grade_stock_movements(
  new_activities: InitializedActivityRecords,
  stocksdata: StockData,
  summary_id: number,
): Promise<void> {
  const { new_grade_activity } = new_activities;
  const todayDate = new Date().toISOString().split('T')[0]; // YYYY-MM-DD

  if (new_grade_activity.length === 0) {
    console.log('No new grade activities to process.');
    return;
  }

  // --- 1. Parallelized Data Fetching ---
  
  const processingQuery = `
    SELECT
        dgp.grade,
        SUM(dgp.input_qty) AS total_to_processing,
        SUM(dgp.output_qty) AS total_from_processing,
        SUM(dgp.processing_loss_gain_qty) AS total_loss_gain
    FROM daily_processes dp
    JOIN daily_grade_processing dgp ON dp.id = dgp.process_id
    WHERE dp.summary_id = ?
    GROUP BY dgp.grade
  `;

  const inboundQuery = `
    SELECT
        grade,
        SUM(delivered_qty) AS total_inbound
    FROM instructed_batches
    WHERE summary_id = ?
    GROUP BY grade
  `;

  const outboundQuery = `
    SELECT
        dispatched_grade,
        SUM(dispatched_quantity) AS total_outbound
    FROM daily_outbounds
    WHERE summary_id = ?
    GROUP BY dispatched_grade
  `;

  const adjustmentQuery = `
    SELECT
        grade,
        SUM(adjusted_quantity) AS total_adjustment
    FROM stock_adjustment
    WHERE summary_id = ?
    GROUP BY grade
  `;

  // Execute all 4 queries concurrently
  const [
    processingResults,
    inboundResults,
    outboundResults,
    adjustmentResults
  ] = await Promise.all([
    query<GradeProcessingTotals[]>({ query: processingQuery, values: [summary_id] }),
    query<GradeInboundTotals[]>({ query: inboundQuery, values: [summary_id] }),
    query<GradeOutboundTotals[]>({ query: outboundQuery, values: [summary_id] }),
    query<GradeAdjustmentTotals[]>({ query: adjustmentQuery, values: [summary_id] })
  ]);

  // Create Maps for O(1) lookup
  const processingMap = new Map((processingResults || []).map((row) => [row.grade, row]));
  const inboundMap = new Map((inboundResults || []).map((row) => [row.grade, row.total_inbound]));
  const outboundMap = new Map((outboundResults || []).map((row) => [row.dispatched_grade, row.total_outbound]));
  const adjustmentMap = new Map((adjustmentResults || []).map((row) => [row.grade, row.total_adjustment]));


  // --- 2. Iterate, Calculate, and Update Each Activity Record ---

  for (const activity of new_grade_activity) {
    const grade = activity.grade;

    // Set defaults and metadata
    activity.date = todayDate;
    activity.summary_id = summary_id;

    // 2a. Apply Aggregated Transaction Quantities
    const procData = processingMap.get(grade);
    
    // Explicit Number() casting for safety
    activity.to_processing_qty = Number(procData?.total_to_processing) || 0;
    activity.from_processing_qty = Number(procData?.total_from_processing) || 0;
    activity.loss_gain_qty = Number(procData?.total_loss_gain) || 0;
    
    activity.inbound_qty = Number(inboundMap.get(grade)) || 0;
    activity.outbound_qty = Number(outboundMap.get(grade)) || 0;
    activity.stock_adjustment_qty = Number(adjustmentMap.get(grade)) || 0;

    // 2b. xbs_closing_stock (From Stocks Data)
    activity.xbs_closing_stock = Number(stocksdata.grades_closing_balances[grade]) || 0;

    // 2c. opening_qty (From Previous Day's Closing Stock)
    const openingQtyQuery = `
      SELECT xbs_closing_stock
      FROM daily_grade_activities
      WHERE grade = ?
      ORDER BY date DESC
      LIMIT 1
    `;
    const prevStockResult = (await query<PreviousClosingStock[]>({
      query: openingQtyQuery,
      values: [grade],
    })) || [];

    activity.opening_qty = Number(prevStockResult[0]?.xbs_closing_stock) || 0;

    // 2d. regrade_discrepancy (Final Calculation)
    const additions =
      activity.opening_qty +
      activity.from_processing_qty +
      activity.loss_gain_qty +
      activity.inbound_qty +
      activity.stock_adjustment_qty;

    const subtractions =
      activity.to_processing_qty +
      activity.outbound_qty;

    const calculatedClosing = additions - subtractions;

    activity.regrade_discrepancy = activity.xbs_closing_stock - calculatedClosing;
  }

  // --- 3. Save All Updated Records (Bulk Insert with UPSERT) ---

  const gradeFields = [
    'summary_id', 'date', 'grade', 'opening_qty', 'to_processing_qty',
    'from_processing_qty', 'loss_gain_qty', 'inbound_qty', 'outbound_qty',
    'stock_adjustment_qty', 'xbs_closing_stock', 'regrade_discrepancy',
  ];

  const valuesPlaceholder = new_grade_activity.map(() => `(${gradeFields.map(() => '?').join(', ')})`).join(', ');
  
  const allValues: (string | number)[] = new_grade_activity.flatMap((activity) => [
    activity.summary_id, activity.date, activity.grade.toUpperCase(), activity.opening_qty, activity.to_processing_qty,
    activity.from_processing_qty, activity.loss_gain_qty, activity.inbound_qty, activity.outbound_qty,
    activity.stock_adjustment_qty, activity.xbs_closing_stock, activity.regrade_discrepancy,
  ]);
  
  // OPTIMIZATION: Uses ON DUPLICATE KEY UPDATE to handle existing records efficiently
  const insertQuery = `
    INSERT INTO daily_grade_activities (${gradeFields.join(', ')})
    VALUES ${valuesPlaceholder}
    ON DUPLICATE KEY UPDATE
        opening_qty = VALUES(opening_qty),
        to_processing_qty = VALUES(to_processing_qty),
        from_processing_qty = VALUES(from_processing_qty),
        loss_gain_qty = VALUES(loss_gain_qty),
        inbound_qty = VALUES(inbound_qty),
        outbound_qty = VALUES(outbound_qty),
        stock_adjustment_qty = VALUES(stock_adjustment_qty),
        xbs_closing_stock = VALUES(xbs_closing_stock),
        regrade_discrepancy = VALUES(regrade_discrepancy)
  `;

  try {
    const result = await query<ResultSetHeader>({
      query: insertQuery,
      values: allValues,
    });
    console.log(`Successfully processed ${result?.affectedRows} grade activity records.`);
  } catch (error) {
    console.error('Failed to insert daily_grade_activities:', error);
    throw new Error('Database insertion failed for grade activities.');
  }
}


/**
 * Calculates all daily stock movements for new strategy activities based on transaction tables,
 * determines opening and closing stock, calculates discrepancy, and saves the final records.
 *
 * @param new_activities The initialized activity records containing the list of strategy to calculate.
 * @param stocksdata The stocks data including the current xbs_closing_stock values.
 * @param summary_id The ID linking the activities to the parent daily summary.
 */
export async function update_strategy_stock_movements(
  new_activities: InitializedActivityRecords,
  stocksdata: StockData,
  summary_id: number,
): Promise<void> {
  const { new_strategy_activity } = new_activities;
  const todayDate = new Date().toISOString().split('T')[0]; // YYYY-MM-DD

  if (new_strategy_activity.length === 0) {
    console.log('No new strategy activities to process.');
    return;
  }

  // --- 1. Parallelized Data Fetching ---
  // We fetch all aggregates concurrently to reduce total wait time.

  const processingQuery = `
    SELECT
        dsp.strategy,
        SUM(dsp.input_qty) AS total_to_processing,
        SUM(dsp.output_qty) AS total_from_processing,
        SUM(dsp.processing_loss_gain_qty) AS total_loss_gain
    FROM daily_processes dp
    JOIN daily_strategy_processing dsp ON dp.id = dsp.process_id
    WHERE dp.summary_id = ?
    GROUP BY dsp.strategy
  `;

  const inboundQuery = `
    SELECT
        strategy,
        SUM(delivered_qty) AS total_inbound
    FROM instructed_batches
    WHERE summary_id = ?
    GROUP BY strategy
  `;

  const outboundQuery = `
    SELECT
        dispatched_strategy,
        SUM(dispatched_quantity) AS total_outbound
    FROM daily_outbounds
    WHERE summary_id = ?
    GROUP BY dispatched_strategy
  `;

  const adjustmentQuery = `
    SELECT
        strategy,
        SUM(adjusted_quantity) AS total_adjustment
    FROM stock_adjustment
    WHERE summary_id = ?
    GROUP BY strategy
  `;

  // Execute all 4 queries in parallel
  const [
    processingResults,
    inboundResults,
    outboundResults,
    adjustmentResults
  ] = await Promise.all([
    query<StrategyProcessingTotals[]>({ query: processingQuery, values: [summary_id] }),
    query<StrategyInboundTotals[]>({ query: inboundQuery, values: [summary_id] }),
    query<StrategyOutboundTotals[]>({ query: outboundQuery, values: [summary_id] }),
    query<StrategyAdjustmentTotals[]>({ query: adjustmentQuery, values: [summary_id] })
  ]);

  // Create Maps for O(1) lookup
  const processingMap = new Map((processingResults || []).map((row) => [row.strategy, row]));
  const inboundMap = new Map((inboundResults || []).map((row) => [row.strategy, row.total_inbound]));
  const outboundMap = new Map((outboundResults || []).map((row) => [row.dispatched_strategy, row.total_outbound]));
  const adjustmentMap = new Map((adjustmentResults || []).map((row) => [row.strategy, row.total_adjustment]));


  // --- 2. Iterate, Calculate, and Update Each Activity Record ---

  for (const activity of new_strategy_activity) {
    const strategy = activity.strategy;

    // Set defaults and metadata
    activity.date = todayDate;
    activity.summary_id = summary_id;

    // 2a. Apply Aggregated Transaction Quantities
    const procData = processingMap.get(strategy);
    
    // Use Number() to ensure type safety for arithmetic
    activity.to_processing_qty = Number(procData?.total_to_processing) || 0;
    activity.from_processing_qty = Number(procData?.total_from_processing) || 0;
    activity.loss_gain_qty = Number(procData?.total_loss_gain) || 0;
    
    activity.inbound_qty = Number(inboundMap.get(strategy)) || 0;
    activity.outbound_qty = Number(outboundMap.get(strategy)) || 0;
    activity.stock_adjustment_qty = Number(adjustmentMap.get(strategy)) || 0;

    // 2b. xbs_closing_stock (From Stocks Data)
    activity.xbs_closing_stock = Number(stocksdata.strategies_closing_balances[strategy]) || 0;

    // 2c. opening_qty (From Previous Day's Closing Stock)
    const openingQtyQuery = `
      SELECT xbs_closing_stock
      FROM daily_strategy_activities
      WHERE strategy = ?
      ORDER BY date DESC
      LIMIT 1
    `;
    const prevStockResult = (await query<PreviousClosingStock[]>({
      query: openingQtyQuery,
      values: [strategy],
    })) || [];

    activity.opening_qty = Number(prevStockResult[0]?.xbs_closing_stock) || 0;

    // 2d. regrade_discrepancy (Final Calculation)
    // Formula: Closing - (Opening + Additions - Subtractions)
    
    const additions =
      activity.opening_qty +
      activity.from_processing_qty +
      activity.loss_gain_qty +
      activity.inbound_qty +
      activity.stock_adjustment_qty;

    const subtractions =
      activity.to_processing_qty +
      activity.outbound_qty;

    const calculatedClosing = additions - subtractions;

    activity.regrade_discrepancy = activity.xbs_closing_stock - calculatedClosing;
  }

  // --- 3. Save All Updated Records (Bulk Insert with UPSERT) ---

  const strategyFields = [
    'summary_id', 'date', 'strategy', 'opening_qty', 'to_processing_qty',
    'from_processing_qty', 'loss_gain_qty', 'inbound_qty', 'outbound_qty',
    'stock_adjustment_qty', 'xbs_closing_stock', 'regrade_discrepancy',
  ];

  const valuesPlaceholder = new_strategy_activity.map(() => `(${strategyFields.map(() => '?').join(', ')})`).join(', ');
  
  const allValues: (string | number)[] = new_strategy_activity.flatMap((activity) => [
    activity.summary_id, activity.date, activity.strategy.toUpperCase(), activity.opening_qty, activity.to_processing_qty,
    activity.from_processing_qty, activity.loss_gain_qty, activity.inbound_qty, activity.outbound_qty,
    activity.stock_adjustment_qty, activity.xbs_closing_stock, activity.regrade_discrepancy,
  ]);
  
  // OPTIMIZATION: ON DUPLICATE KEY UPDATE prevents unique constraint errors by updating existing rows
  const insertQuery = `
    INSERT INTO daily_strategy_activities (${strategyFields.join(', ')}) 
    VALUES ${valuesPlaceholder} 
    ON DUPLICATE KEY UPDATE
        opening_qty = VALUES(opening_qty),
        to_processing_qty = VALUES(to_processing_qty),
        from_processing_qty = VALUES(from_processing_qty),
        loss_gain_qty = VALUES(loss_gain_qty),
        inbound_qty = VALUES(inbound_qty),
        outbound_qty = VALUES(outbound_qty),
        stock_adjustment_qty = VALUES(stock_adjustment_qty),
        xbs_closing_stock = VALUES(xbs_closing_stock),
        regrade_discrepancy = VALUES(regrade_discrepancy)
  `;

  try {
    const result = await query<ResultSetHeader>({
      query: insertQuery,
      values: allValues,
    });
    console.log(`Successfully processed ${result?.affectedRows} strategy activity records.`);
  } catch (error) {
    console.error('Failed to insert daily_strategy_activities:', error);
    throw new Error('Database insertion failed for strategy activities.');
  }
}

export interface BatchItem {
    mark: string | number | null;
    grade: string | number | null;
    cost: string | number | null;
    differential: string | number | null;
}

export interface SheetData {
    fileName: string; 
    sheetName: string;
    hegde_level: string | number | null;
    date: string | number | null;
    batch_list: BatchItem[];
}

export interface DatabaseBatchItem {
    lot: string | number | null;
    grade: string | number | null;
    price: string | number | null;
    market_level: string | number | null;
    differential: string | number | null;
    cert: string | number | null;
}

export interface DatabaseSheetData {
    fileName: string;
    cost_usd_50_db: string | number | null;
    database_batch_list: DatabaseBatchItem[];
}

export interface ProcessedPurchaseFile {
    ds_sheets: SheetData[];
    database_sheet: DatabaseSheetData | null;
}

export interface CatalogueRecord {
    sale_type: string;
    sale_number: string | number | null;
    outturn: string | number | null;
    grower_mark: string | number | null;
    lot_number: string | number | null;
    weight: string | number | null;
    grade: string | number | null;
    season: string | number | null;
    certification: string | number | null;
    batch_number: string | number | null;
    cost_usd_50: string | number | null;
    hedge_usc_lb: string | number | null;
    diff_usc_lb: string | number | null;
    trade_month: string | number | null;
}


function convertDateToTradeMonth(dateValue: string | number | null): string | null {
    if (dateValue === null || dateValue === undefined) return null;
    const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let date: Date;

    if (typeof dateValue === 'number') {
        try {
            const parsedDate = XLSX.SSF.parse_date_code(dateValue);
            date = new Date(parsedDate.y, parsedDate.m - 1, parsedDate.d);
        } catch (e) { return null; }
    } else if (typeof dateValue === 'string') {
        const parts = dateValue.split('.');
        if (parts.length < 3) return null;
        try {
            const year = parseInt(parts[2].length === 2 ? `20${parts[2]}` : parts[2]);
            const month = parseInt(parts[1]) - 1; 
            const day = parseInt(parts[0]);
            date = new Date(year, month, day);
        } catch (e) { return null; }
    } else { return null; }
    
    if (isNaN(date.getTime())) return null;
    return `${monthNames[date.getMonth()]}-${date.getFullYear()}`;
}

export function readFileAsArrayBuffer(file: File): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (e) => resolve(new Uint8Array(e.target?.result as ArrayBuffer));
        reader.onerror = (e) => reject(new Error(`Failed to read file ${file.name}`));
        reader.readAsArrayBuffer(file);
    });
}

function processPurchaseFileContent(excelFileArrayBuffer: Uint8Array, fileName: string): ProcessedPurchaseFile {
    const workbook = XLSX.read(excelFileArrayBuffer, { type: 'array' });
    const processedFile: ProcessedPurchaseFile = { ds_sheets: [], database_sheet: null };
    
    const dsSheetNames = workbook.SheetNames.filter(name => name.includes('DS'));
    const dbSheetName = workbook.SheetNames.find(name => name.includes('Database'));

    // 1. Process DS Sheets
    for (const sheetName of dsSheetNames) {
        const worksheet = workbook.Sheets[sheetName];
        if (!worksheet) continue;

        const sheetResult: SheetData = {
            fileName, sheetName,
            hegde_level: worksheet['G2'] ? worksheet['G2'].v : null,
            date: worksheet['A3'] ? worksheet['A3'].v : null, 
            batch_list: []
        };

        const sheetDataArray: any[] = XLSX.utils.sheet_to_json(worksheet, { header: 1, range: 6, defval: null });
        if (sheetDataArray.length < 1) continue;
        
        const headerRow = (sheetDataArray[0] as any[]).map(h => (h && typeof h === 'string' ? h.trim().toUpperCase() : h));
        const dataRows = sheetDataArray.slice(1);

        const colIndices: any = {};
        ['MARK', 'GRADE', 'CPRICE', 'DIFFERENTIAL', 'LOT'].forEach(k => {
             const idx = headerRow.indexOf(k);
             if (idx !== -1) colIndices[k] = idx;
        });

        for (const row of dataRows) {
            const lotValue = colIndices['LOT'] !== undefined ? row[colIndices['LOT']] : null;
            if (!lotValue || (typeof lotValue === 'string' && !lotValue.trim())) break;

            sheetResult.batch_list.push({
                mark: colIndices['MARK'] !== undefined ? row[colIndices['MARK']] : null,
                grade: colIndices['GRADE'] !== undefined ? row[colIndices['GRADE']] : null,
                cost: colIndices['CPRICE'] !== undefined ? row[colIndices['CPRICE']] : null,
                differential: colIndices['DIFFERENTIAL'] !== undefined ? row[colIndices['DIFFERENTIAL']] : null,
            });
        }
        processedFile.ds_sheets.push(sheetResult);
    }

    // 2. Process Database Sheet
    if (dbSheetName) {
        const worksheet = workbook.Sheets[dbSheetName];
        const db_cost_usd_50 = worksheet['H2'] ? worksheet['H2'].v : null;
        const sheetDataArray: any[] = XLSX.utils.sheet_to_json(worksheet, { header: 1, range: 4, defval: null });

        if (sheetDataArray.length > 1) {
            const headerRow = (sheetDataArray[0] as any[]).map(h => (h && typeof h === 'string' ? h.trim().toUpperCase() : h));
            const dataRows = sheetDataArray.slice(1);
            
            const dbColIndices: any = {};
            ['LOT', 'GRADE', 'PRICE', 'MARKET LEVEL', 'DIFFERENTIAL', 'CERT', 'SALE'].forEach(k => {
                 const idx = headerRow.indexOf(k);
                 if (idx !== -1) dbColIndices[k] = idx;
            });

            const filteredBatchList: DatabaseBatchItem[] = [];
            for (const row of dataRows) {
                const saleValue = dbColIndices['SALE'] !== undefined ? String(row[dbColIndices['SALE']] || '').trim().toUpperCase() : null;
                if (saleValue === 'DS') {
                    filteredBatchList.push({
                        lot: dbColIndices['LOT'] !== undefined ? row[dbColIndices['LOT']] : null,
                        grade: dbColIndices['GRADE'] !== undefined ? row[dbColIndices['GRADE']] : null,
                        price: dbColIndices['PRICE'] !== undefined ? row[dbColIndices['PRICE']] : null,
                        market_level: dbColIndices['MARKET LEVEL'] !== undefined ? row[dbColIndices['MARKET LEVEL']] : null,
                        differential: dbColIndices['DIFFERENTIAL'] !== undefined ? row[dbColIndices['DIFFERENTIAL']] : null,
                        cert: dbColIndices['CERT'] !== undefined ? row[dbColIndices['CERT']] : null,
                    });
                }
            }
            processedFile.database_sheet = { fileName, cost_usd_50_db: db_cost_usd_50, database_batch_list: filteredBatchList };
        }
    }
    return processedFile;
}

export function processCatalogueSummary(excelFileArrayBuffer: Uint8Array, fileName: string, processedPurchaseData: ProcessedPurchaseFile): CatalogueRecord[] {
    const workbook = XLSX.read(excelFileArrayBuffer, { type: 'array' });
    const records: CatalogueRecord[] = [];
    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];
    if (!worksheet) return records;

    const rawData: any[] = XLSX.utils.sheet_to_json(worksheet, { header: 1, defval: null });
    if (rawData.length === 0) return records;

    const headerRow = (rawData[0] as string[]).map(h => (h && typeof h === 'string' ? h.trim() : h));
    const dataRows = rawData.slice(1);

    const colIndices: any = {};
    ['Sale No.', 'Outturn', 'Grower Marks', 'Lot No.', 'Kilos', 'Grade', 'Season', 'Certification', 'Batch No.', 'Costs', 'Hedge(USC/LB)', 'Diff(USC/LB)', 'Trade Month'].forEach(k => {
         const idx = headerRow.indexOf(k);
         if (idx !== -1) colIndices[k] = idx;
    });

    const getCellValue = (row: any[], header: string) => colIndices[header] !== undefined ? row[colIndices[header]] : null;

    for (const row of dataRows) {
        const csTradeMonth = getCellValue(row, 'Trade Month');
        const csOutturn = String(getCellValue(row, 'Outturn') || '').toUpperCase();
        const csGrade = String(getCellValue(row, 'Grade') || '').toUpperCase();
        const csLotNumber = String(getCellValue(row, 'Lot No.') || '').toUpperCase();
        const csBatchNumber = getCellValue(row, 'Batch No.');

        if (!csBatchNumber) continue;

        let record: CatalogueRecord = {
            sale_type: "Auction",
            sale_number: getCellValue(row, 'Sale No.'),
            outturn: getCellValue(row, 'Outturn'),
            grower_mark: getCellValue(row, 'Grower Marks'),
            lot_number: getCellValue(row, 'Lot No.'),
            weight: getCellValue(row, 'Kilos'),
            grade: getCellValue(row, 'Grade'),
            season: getCellValue(row, 'Season'),
            certification: getCellValue(row, 'Certification'),
            batch_number: csBatchNumber,
            cost_usd_50: null, hedge_usc_lb: null, diff_usc_lb: null, trade_month: null,
        };

        if (csTradeMonth) {
            record.cost_usd_50 = getCellValue(row, 'Costs');
            record.hedge_usc_lb = getCellValue(row, 'Hedge(USC/LB)');
            record.diff_usc_lb = getCellValue(row, 'Diff(USC/LB)');
            record.trade_month = typeof csTradeMonth === 'number' ? convertDateToTradeMonth(csTradeMonth) : csTradeMonth;
        } else {
            let matchFound = false;
            // Tier 1: DS Sheets
            for (const psSheet of processedPurchaseData.ds_sheets) {
                const psTradeMonth = convertDateToTradeMonth(psSheet.date);
                for (const batchItem of psSheet.batch_list) {
                    const psMark = String(batchItem.mark || '').toUpperCase();
                    const psGrade = String(batchItem.grade || '').toUpperCase();
                    if (psMark.includes(csOutturn) && psGrade === csGrade) {
                        record.cost_usd_50 = batchItem.cost;
                        record.diff_usc_lb = batchItem.differential;
                        record.hedge_usc_lb = psSheet.hegde_level;
                        record.trade_month = psTradeMonth;
                        matchFound = true;
                        break;
                    }
                }
                if (matchFound) break;
            }
            // Tier 2: Database Sheet
            if (!matchFound && processedPurchaseData.database_sheet) {
                for (const dbItem of processedPurchaseData.database_sheet.database_batch_list) {
                    const dbLot = String(dbItem.lot || '').toUpperCase();
                    const dbGrade = String(dbItem.grade || '').toUpperCase();
                    if (dbLot === csLotNumber && dbGrade === csGrade) {
                        record.cost_usd_50 = dbItem.price;
                        record.hedge_usc_lb = dbItem.market_level;
                        record.diff_usc_lb = dbItem.differential;
                        record.certification = dbItem.cert;
                        matchFound = true;
                        break;
                    }
                }
            }
        }
        records.push(record);
    }
    return records;
}

export async function aggregatePurchaseData(files: File[]): Promise<ProcessedPurchaseFile> {
    const finalData: ProcessedPurchaseFile = { ds_sheets: [], database_sheet: null };
    for (const file of files) {
        if (!file.name.match(/\.xls(x)?$/)) continue;
        try {
            const buffer = await readFileAsArrayBuffer(file);
            const fileData = processPurchaseFileContent(buffer, file.name);
            finalData.ds_sheets.push(...fileData.ds_sheets);
            if (!finalData.database_sheet && fileData.database_sheet) {
                finalData.database_sheet = fileData.database_sheet;
            }
        } catch (error) { console.error(`Error processing ${file.name}`, error); }
    }
    return finalData;
}
