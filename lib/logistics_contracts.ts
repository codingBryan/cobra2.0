// Turns rows from the logistics report (BIReports.vbiLogisticReport) into sale_contract records.

export interface LogisticsRow {
  "Sale Ctr."?: string | number | null;
  SMT?: string | number | null; // sale weight in MT (negative in the report)
  Client?: string | null;
  "S.Ship."?: string | null;
  "S.Cert"?: string | null;
}

export interface NewContract {
  contract_number: string;
  client: string | null;
  weight_kilos: number;
  shipping_date: string; // YYYY-MM-DD
  certifications: string[];
  source_rows: number;
}

/**
 * "2027/01 All - 2027/01 All" -> the part after the hyphen is the shipping deadline.
 *   "All" / "Second" -> last day of that month, "First" -> the 15th.
 * Returns YYYY-MM-DD, or null when the text cannot be read.
 */
export function parseShippingDeadline(ship: unknown): string | null {
  const text = String(ship ?? "").trim();
  if (!text) return null;

  const deadline = text.includes("-") ? text.slice(text.lastIndexOf("-") + 1) : text;
  const match = deadline.match(/(\d{4})\s*\/\s*(\d{1,2})\s*([A-Za-z]*)/);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  if (!(month >= 1 && month <= 12)) return null;

  const half = match[3].toLowerCase();
  const day = half === "first" ? 15 : new Date(Date.UTC(year, month, 0)).getUTCDate(); // "all", "second" and anything else: month end

  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * S.Cert text -> certificate names. Plain, case-sensitive substring checks, so "Fairtrade" does not match "RA".
 */
export function certificatesFromSCert(sCert: unknown): string[] {
  const text = String(sCert ?? "");
  const certs: string[] = [];
  if (text.includes("CP")) certs.push("CAFE");
  if (text.includes("RA")) certs.push("RFA");
  if (text.includes("AAA")) certs.push("AAA");
  if (text.includes("EUDR")) certs.push("EUDR");
  return certs;
}

export interface BuildResult {
  contracts: NewContract[];
  skipped: { contract_number: string; reason: string }[];
}

/**
 * Groups report rows by Sale Ctr., drops contracts that already exist, and builds the records to insert.
 * A contract with no S.Cert value is ignored. A contract with several rows gets the summed MT, the first row's client / ship text and the union of certificates.
 */
export function buildNewContracts(rows: LogisticsRow[], existingNumbers: Set<string>): BuildResult {
  const grouped = new Map<string, LogisticsRow[]>();
  for (const row of rows) {
    const number = String(row["Sale Ctr."] ?? "").trim();
    if (!number) continue;
    const list = grouped.get(number);
    if (list) list.push(row);
    else grouped.set(number, [row]);
  }

  const contracts: NewContract[] = [];
  const skipped: BuildResult["skipped"] = [];

  grouped.forEach((group, number) => {
    if (existingNumbers.has(number)) return;

    // No S.Cert value on any of its rows (null / blank): never add the contract.
    if (!group.some(r => String(r["S.Cert"] ?? "").trim() !== "")) return;

    const shippingDate = parseShippingDeadline(group[0]["S.Ship."]);
    if (!shippingDate) {
      skipped.push({ contract_number: number, reason: `Could not read the S.Ship. value "${group[0]["S.Ship."] ?? ""}"` });
      return;
    }

    const mt = group.reduce((sum, r) => sum + Math.abs(Number(String(r.SMT ?? 0).replace(/,/g, "")) || 0), 0); // report stores sales as negatives
    const certs = new Set<string>();
    group.forEach(r => certificatesFromSCert(r["S.Cert"]).forEach(c => certs.add(c)));

    const client = String(group[0].Client ?? "").trim();
    contracts.push({
      contract_number: number,
      client: client || null,
      weight_kilos: Math.round(mt * 1000 * 100) / 100, // MT -> kg
      shipping_date: shippingDate,
      certifications: Array.from(certs),
      source_rows: group.length,
    });
  });

  return { contracts, skipped };
}
