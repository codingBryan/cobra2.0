"use client";

import React, { useEffect, useMemo, useState } from 'react';
import { ResponsiveContainer, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend, Rectangle } from 'recharts';
import { Search, X, RefreshCw } from 'lucide-react';

// --- Types ---
interface ConfirmationRow {
  id: number;
  season: string;
  sale_number: string;
  lot_number: string;
  grower_marks: string | null;
  grade: string | null;
  weight: string | number;
  price_usd_50: string | number | null;
  quality: string | null;
  certifications: string | null;
  cooperative: string | null;
  buyer: string | null;
  created_at: string;
}

interface ParsedCert { name: string; skl: boolean }

interface Lot {
  row: ConfirmationRow;
  kg: number;
  coop: string;
  buyer: string;
  isUs: boolean;          // bought by Kenyacof
  certs: ParsedCert[];
  anySkl: boolean;
}

interface CertAgg { cert: string; total: number; skl: number; us: number; others: number; lots: number }
interface CoopAgg { name: string; lots: number; total: number; us: number; others: number; skl: number; certs: string[] }

interface Props {
  unit: 'kg' | 'bag' | 'mt';
  unitLabel: string;
  toUnit: (kg: number) => number;
  fmt: (kg: number) => string;      // formats a kg value in the selected unit
}

// --- Helpers ---
const NO_COOP = '(No cooperative)';
const NO_BUYER = '(Unknown buyer)';
const TEAL = '#007680';
const LIGHT_BLUE = '#A4DBE8';
const US_COLOR = TEAL;
const OTHERS_COLOR = LIGHT_BLUE;
const SKL_COLOR = TEAL;
const NON_SKL_COLOR = LIGHT_BLUE;
const BAR_RADIUS = 8;

const isKenyacof = (buyer: string) => /kenyacof/i.test(buyer);

// "CAFÉ" -> "CAFE" so spelling variants group together.
const normalizeCertName = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toUpperCase();

// "RFA, AAA(SKL), CAFÉ(SKL)" -> [{RFA,false},{AAA,true},{CAFE,true}]
// A "(SKL)" suffix means the certificate is under our supply chain.
function parseCertifications(raw: string | null | undefined): ParsedCert[] {
  const byName = new Map<string, boolean>();
  (raw || '').split(',').forEach(part => {
    const token = part.trim();
    if (!token) return;
    const m = token.match(/^(.*?)\s*\(\s*SKL\s*\)\s*$/i);
    const name = normalizeCertName(m ? m[1] : token);
    if (!name) return;
    byName.set(name, (byName.get(name) || false) || !!m);
  });
  return Array.from(byName, ([name, skl]) => ({ name, skl }));
}

const num = (v: unknown) => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? ''));
  return isFinite(n) ? n : 0;
};

const pct = (part: number, whole: number) => (whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : '—');

// created_at -> local YYYY-MM-DD, so it compares directly with the <input type="date"> values.
const dateKey = (value: unknown): string => {
  const d = new Date(String(value ?? ''));
  if (isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const saleSort = (a: string, b: string) => String(a).localeCompare(String(b), undefined, { numeric: true });

const Panel = ({ title, subtitle, right, children, className = '', style }: {
  title: string; subtitle?: string; right?: React.ReactNode; children?: React.ReactNode; className?: string; style?: React.CSSProperties;
}) => (
  <div className={`flex flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm ${className}`} style={style}>
    <div className="flex shrink-0 items-center justify-between gap-4 border-b border-slate-200 bg-[#F5F5F3] px-4 py-2">
      <div>
        <div className="text-sm font-bold text-[#51534a]">{title}</div>
        {subtitle ? <div className="text-[11px] text-[#968C83]">{subtitle}</div> : null}
      </div>
      {right}
    </div>
    <div className="flex min-h-0 flex-1 flex-col p-3">{children}</div>
  </div>
);

const Kpi = ({ label, value, sub, highlight }: { label: string; value: string; sub?: string; highlight?: React.ReactNode }) => (
  <div className="rounded-xl border border-[#968C83]/20 bg-white px-4 py-2 shadow-sm">
    <div className="text-[10px] font-bold uppercase tracking-wider text-[#968C83]">{label}</div>
    <div className="text-lg font-black leading-tight text-[#51534a]">{value}</div>
    {sub ? <div className="text-[10px] font-medium text-[#007680]">{sub}</div> : null}
    {highlight}
  </div>
);

const CertChip = ({ cert }: { cert: ParsedCert }) => (
  <span
    className={`rounded-full border px-2 py-0.5 text-[10px] font-bold ${
      cert.skl ? 'border-[#5B3427]/30 bg-[#5B3427]/10 text-[#5B3427]' : 'border-[#007680]/20 bg-[#A4DBE8]/30 text-[#007680]'
    }`}
    title={cert.skl ? 'Under our supply chain (SKL)' : undefined}
  >
    {cert.name}{cert.skl ? ' (SKL)' : ''}
  </span>
);

type ChartView = 'buyer' | 'skl' | 'byBuyer';

export function CooperativesTab({ unit, unitLabel, toUnit, fmt }: Props) {
  const [rows, setRows] = useState<ConfirmationRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [season, setSeason] = useState<string>('');          // '' until loaded; 'ALL' = every season
  const [search, setSearch] = useState('');
  const [selectedCoop, setSelectedCoop] = useState<string | null>(null);
  const [perfSort, setPerfSort] = useState<'desc' | 'asc' | null>(null);   // null = by sold volume
  const [chartView, setChartView] = useState<ChartView>('buyer');
  const [dateFrom, setDateFrom] = useState('');   // created_at range (inclusive), '' = open
  const [dateTo, setDateTo] = useState('');
  const [selectedCerts, setSelectedCerts] = useState<string[]>([]);   // empty = all certificates
  const [certMatch, setCertMatch] = useState<'any' | 'all'>('any');
  const [wide, setWide] = useState(true);                              // side-by-side layout (>= 1024px)

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const update = () => setWide(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/cooperative_sales');
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || json.message || 'Failed to load auction confirmations.');
      setRows(json.data || []);
    } catch (e: any) {
      setError(e.message || 'Failed to load auction confirmations.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, []);

  const seasons = useMemo(
    () => Array.from(new Set(rows.map(r => r.season).filter(Boolean))).sort().reverse(),
    [rows]
  );

  // Default to the latest season once data arrives.
  useEffect(() => {
    if (!season && seasons.length) setSeason(seasons[0]);
  }, [seasons, season]);

  // Certified lots in the chosen season / date range, enriched with parsed certificates and the buyer flag.
  // Lots with no certificate are excluded from the whole tab.
  const baseLots = useMemo<Lot[]>(() => {
    return rows
      .filter(r => season === 'ALL' || r.season === season)
      .filter(r => {
        if (!dateFrom && !dateTo) return true;
        const key = dateKey(r.created_at);
        if (!key) return false;
        return (!dateFrom || key >= dateFrom) && (!dateTo || key <= dateTo);
      })
      .map(r => {
        const certs = parseCertifications(r.certifications);
        const buyer = (r.buyer || '').trim() || NO_BUYER;
        return {
          row: r,
          kg: num(r.weight),
          coop: (r.cooperative || '').trim() || NO_COOP,
          buyer,
          isUs: isKenyacof(buyer),
          certs,
          anySkl: certs.some(c => c.skl),
        };
      })
      .filter(l => l.certs.length > 0);
  }, [rows, season, dateFrom, dateTo]);

  // Certificates available to filter on, biggest volume first.
  const certOptions = useMemo(() => {
    const vol = new Map<string, number>();
    baseLots.forEach(l => {
      l.certs.forEach(c => vol.set(c.name, (vol.get(c.name) || 0) + l.kg));
    });
    return Array.from(vol.entries()).sort((a, b) => b[1] - a[1]).map(([name]) => name);
  }, [baseLots]);

  // Drop selected certificates that don't exist in the chosen season.
  useEffect(() => {
    setSelectedCerts(prev => {
      const next = prev.filter(c => certOptions.includes(c));
      return next.length === prev.length ? prev : next;
    });
  }, [certOptions]);

  const toggleCert = (cert: string) =>
    setSelectedCerts(prev => (prev.includes(cert) ? prev.filter(c => c !== cert) : [...prev, cert]));

  // Lots after the certificate filter (Any = carries at least one selected certificate, All = carries every one).
  const seasonLots = useMemo<Lot[]>(() => {
    if (selectedCerts.length === 0) return baseLots;
    return baseLots.filter(l => {
      const names = new Set(l.certs.map(c => c.name));
      return certMatch === 'all' ? selectedCerts.every(c => names.has(c)) : selectedCerts.some(c => names.has(c));
    });
  }, [baseLots, selectedCerts, certMatch]);

  const coopAggs = useMemo<CoopAgg[]>(() => {
    const map = new Map<string, CoopAgg & { certSet: Set<string> }>();
    seasonLots.forEach(l => {
      let a = map.get(l.coop);
      if (!a) { a = { name: l.coop, lots: 0, total: 0, us: 0, others: 0, skl: 0, certs: [], certSet: new Set() }; map.set(l.coop, a); }
      a.lots += 1;
      a.total += l.kg;
      if (l.isUs) a.us += l.kg; else a.others += l.kg;
      if (l.anySkl) a.skl += l.kg;
      l.certs.forEach(c => a!.certSet.add(c.name));
    });
    return Array.from(map.values())
      .map(({ certSet, ...rest }) => ({ ...rest, certs: Array.from(certSet).sort() }))
      .sort((a, b) => b.total - a.total);
  }, [seasonLots]);

  // The lots every figure below is computed from: one cooperative, or all of them.
  const scopeLots = useMemo(
    () => (selectedCoop ? seasonLots.filter(l => l.coop === selectedCoop) : seasonLots),
    [seasonLots, selectedCoop]
  );

  // Per certificate. A lot with several certificates counts in full under each of them,
  // so the rows overlap and don't add up to the total.
  const certAggs = useMemo<CertAgg[]>(() => {
    const map = new Map<string, CertAgg>();
    const add = (cert: string, l: Lot, skl: boolean) => {
      let a = map.get(cert);
      if (!a) { a = { cert, total: 0, skl: 0, us: 0, others: 0, lots: 0 }; map.set(cert, a); }
      a.lots += 1;
      a.total += l.kg;
      if (skl) a.skl += l.kg;
      if (l.isUs) a.us += l.kg; else a.others += l.kg;
    };
    const wanted = (cert: string) => selectedCerts.length === 0 || selectedCerts.includes(cert);
    scopeLots.forEach(l => {
      l.certs.forEach(c => {
        if (wanted(c.name)) add(c.name, l, c.skl);
      });
    });
    return Array.from(map.values()).sort((a, b) => b.total - a.total);
  }, [scopeLots, selectedCerts]);

  const buyerAggs = useMemo(() => {
    const map = new Map<string, { buyer: string; total: number; isUs: boolean }>();
    scopeLots.forEach(l => {
      const a = map.get(l.buyer) || { buyer: l.buyer, total: 0, isUs: l.isUs };
      a.total += l.kg;
      map.set(l.buyer, a);
    });
    return Array.from(map.values()).sort((a, b) => b.total - a.total);
  }, [scopeLots]);

  const totals = useMemo(() => {
    let total = 0, us = 0, skl = 0, sklUs = 0;
    scopeLots.forEach(l => { total += l.kg; if (l.isUs) us += l.kg; if (l.anySkl) { skl += l.kg; if (l.isUs) sklUs += l.kg; } });
    return { total, us, others: total - us, skl, sklUs, lots: scopeLots.length };
  }, [scopeLots]);

  // Cooperative list for the search box.
  const searchMatches = useMemo(() => {
    const q = search.trim().toLowerCase();
    return q ? coopAggs.filter(c => c.name.toLowerCase().includes(q)) : coopAggs;
  }, [coopAggs, search]);

  // The list as displayed: by sold volume, or by supply chain performance when that header is clicked
  // (highest first, then lowest first, then back). Ties keep the bigger cooperative first.
  const sortedMatches = useMemo(() => {
    if (!perfSort) return searchMatches;
    const share = (c: CoopAgg) => (c.total > 0 ? c.us / c.total : 0);
    const dir = perfSort === 'desc' ? -1 : 1;
    return [...searchMatches].sort((a, b) => dir * (share(a) - share(b)) || b.total - a.total);
  }, [searchMatches, perfSort]);

  const cyclePerfSort = () => setPerfSort(prev => (prev === null ? 'desc' : prev === 'desc' ? 'asc' : null));

  const handleSearchChange = (value: string) => {
    setSearch(value);
    // Picking a suggestion from the box opens that cooperative straight away.
    const exact = coopAggs.find(c => c.name.toLowerCase() === value.trim().toLowerCase());
    if (exact) setSelectedCoop(exact.name);
    else if (selectedCoop) setSelectedCoop(null);
  };

  const openCoop = (name: string) => { setSelectedCoop(name); setSearch(name); };
  const clearCoop = () => { setSelectedCoop(null); setSearch(''); };

  // If the season changes and the cooperative has no lots in it, drop the selection.
  useEffect(() => {
    if (selectedCoop && !coopAggs.some(c => c.name === selectedCoop)) setSelectedCoop(null);
  }, [coopAggs, selectedCoop]);

  const detailLots = useMemo(
    () => [...scopeLots].sort((a, b) => b.row.season.localeCompare(a.row.season) || saleSort(b.row.sale_number, a.row.sale_number) || saleSort(a.row.lot_number, b.row.lot_number)),
    [scopeLots]
  );

  // --- Chart data ---
  const buyerSplitData = certAggs.map(a => ({ name: a.cert, 'Kenyacof (us)': toUnit(a.us), 'Other buyers': toUnit(a.others) }));
  const sklSplitData = certAggs.map(a => ({ name: a.cert, 'Supply chain (SKL)': toUnit(a.skl), 'Not supply chain': toUnit(a.total - a.skl) }));
  const byBuyerData = buyerAggs.slice(0, 10).map(b => ({ name: b.buyer, Volume: toUnit(b.total), isUs: b.isUs }));

  const chartTooltip = (value: any) => `${new Intl.NumberFormat('en-US', { maximumFractionDigits: unit === 'mt' ? 2 : 0 }).format(Number(value))} ${unitLabel}`;
  const axisTick = { fontSize: 10, fill: '#968C83' };

  const scopeTitle = selectedCoop ? selectedCoop : 'All cooperatives';

  // Share of the supply-chain (SKL) volume that Kenyacof bought: red below 50%, green otherwise.
  const sklUsShare = totals.skl > 0 ? Number(((totals.sklUs / totals.skl) * 100).toFixed(1)) : null;

  // Rounds the outer corners of a stack. When the other segment is empty, this one gets all four.
  const roundedSegment = (position: 'bottom' | 'top', otherKey: string) => (p: any) => {
    const alone = !(p.payload?.[otherKey] > 0);
    const r = BAR_RADIUS;
    const radius: [number, number, number, number] = alone ? [r, r, r, r] : position === 'top' ? [r, r, 0, 0] : [0, 0, r, r];
    return <Rectangle {...p} radius={radius} />;
  };

  // Plain array (not a Fragment): recharts can't see Bars wrapped in a Fragment under React 19.
  const [bottomKey, topKey] = chartView === 'skl'
    ? ['Supply chain (SKL)', 'Not supply chain']
    : ['Kenyacof (us)', 'Other buyers'];
  const stackedBars = [
    <Bar key={bottomKey} dataKey={bottomKey} stackId="a" fill={chartView === 'skl' ? SKL_COLOR : US_COLOR} shape={roundedSegment('bottom', topKey)} />,
    <Bar key={topKey} dataKey={topKey} stackId="a" fill={chartView === 'skl' ? NON_SKL_COLOR : OTHERS_COLOR} shape={roundedSegment('top', bottomKey)} />,
  ];

  if (loading) {
    return <div className="flex flex-1 items-center justify-center text-sm font-medium text-[#968C83]"><RefreshCw size={16} className="mr-2 animate-spin" /> Loading auction confirmations...</div>;
  }
  if (error) {
    return (
      <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">
        {error}
        <button onClick={load} className="ml-3 rounded-lg bg-red-600 px-3 py-1 text-xs font-bold text-white">Retry</button>
      </div>
    );
  }
  if (rows.length === 0) {
    return <div className="rounded-xl border border-[#968C83]/20 bg-white p-6 text-center text-sm italic text-[#968C83]">No auction confirmations found. Upload a sale's confirmations from the Auction Analysis page first.</div>;
  }

  return (
    <div className="flex min-h-0 flex-col gap-3 xl:flex-1">
      {/* Filters */}
      <div className="shrink-0 rounded-2xl border border-slate-200 bg-white px-4 py-2.5 shadow-sm">
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-[260px] flex-1">
            <label className="mb-0.5 block text-[10px] font-bold uppercase tracking-wider text-[#968C83]">Search cooperative</label>
            <div className="relative">
              <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[#968C83]" />
              <input
                list="cooperative-options"
                value={search}
                onChange={e => handleSearchChange(e.target.value)}
                placeholder="Type a cooperative name..."
                className="w-full rounded-lg border border-[#D6D2C4] bg-white py-1.5 pl-8 pr-8 text-xs outline-none focus:ring-2 focus:ring-[#007680]"
              />
              {search && (
                <button onClick={clearCoop} className="absolute right-2 top-1/2 -translate-y-1/2 text-[#968C83] hover:text-[#51534a]" aria-label="Clear search">
                  <X size={14} />
                </button>
              )}
              <datalist id="cooperative-options">
                {coopAggs.map(c => <option key={c.name} value={c.name} />)}
              </datalist>
            </div>
          </div>

          <div>
            <label className="mb-0.5 block text-[10px] font-bold uppercase tracking-wider text-[#968C83]">Season</label>
            <select
              value={season}
              onChange={e => setSeason(e.target.value)}
              className="rounded-lg border border-[#D6D2C4] bg-white px-2 py-1.5 text-xs font-semibold outline-none focus:ring-2 focus:ring-[#007680]"
            >
              <option value="ALL">All seasons</option>
              {seasons.map(s => <option key={s} value={s}>{s}</option>)}
            </select>
          </div>

          <div>
            <label className="mb-0.5 block text-[10px] font-bold uppercase tracking-wider text-[#968C83]">Created from</label>
            <input
              type="date"
              value={dateFrom}
              max={dateTo || undefined}
              onChange={e => setDateFrom(e.target.value)}
              className="rounded-lg border border-[#D6D2C4] bg-white px-2 py-1 text-xs outline-none focus:ring-2 focus:ring-[#007680]"
            />
          </div>
          <div>
            <label className="mb-0.5 block text-[10px] font-bold uppercase tracking-wider text-[#968C83]">Created to</label>
            <input
              type="date"
              value={dateTo}
              min={dateFrom || undefined}
              onChange={e => setDateTo(e.target.value)}
              className="rounded-lg border border-[#D6D2C4] bg-white px-2 py-1 text-xs outline-none focus:ring-2 focus:ring-[#007680]"
            />
          </div>
          {(dateFrom || dateTo) && (
            <button
              onClick={() => { setDateFrom(''); setDateTo(''); }}
              className="rounded-lg border border-[#D6D2C4] bg-white px-3 py-1.5 text-xs font-bold text-[#51534a] hover:bg-[#D6D2C4]/30"
            >
              Clear dates
            </button>
          )}

          <button onClick={load} className="flex items-center gap-1.5 rounded-lg border border-[#D6D2C4] bg-white px-3 py-1.5 text-xs font-bold text-[#51534a] hover:bg-[#D6D2C4]/30" title="Reload from the database">
            <RefreshCw size={13} /> Refresh
          </button>
        </div>

        {/* Certificate filter: pick one or several */}
        <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-[#D6D2C4]/50 pt-2">
          <span className="text-[10px] font-bold uppercase tracking-wider text-[#968C83]">Certifications</span>
          <button
            type="button"
            onClick={() => setSelectedCerts([])}
            className={`rounded-full border px-3 py-1 text-xs font-bold transition ${
              selectedCerts.length === 0 ? 'border-[#007680] bg-[#007680] text-white' : 'border-[#D6D2C4] bg-white text-[#968C83] hover:border-[#007680] hover:text-[#007680]'
            }`}
          >
            ALL
          </button>
          {certOptions.map(cert => (
            <button
              key={cert}
              type="button"
              onClick={() => toggleCert(cert)}
              className={`rounded-full border px-3 py-1 text-xs font-bold transition ${
                selectedCerts.includes(cert) ? 'border-[#007680] bg-[#007680] text-white' : 'border-[#D6D2C4] bg-white text-[#968C83] hover:border-[#007680] hover:text-[#007680]'
              }`}
            >
              {cert}
            </button>
          ))}

          {selectedCerts.length > 1 && (
            <div className="ml-2 flex items-center gap-1 rounded-full border border-[#D6D2C4]/50 bg-[#F5F5F3] p-0.5" title="Any: lots with at least one of the selected certificates. All: lots with every selected certificate.">
              <span className="pl-2 pr-1 text-[10px] font-bold uppercase tracking-wider text-[#968C83]">Match</span>
              {(['any', 'all'] as const).map(m => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setCertMatch(m)}
                  className={`rounded-full px-2.5 py-0.5 text-[10px] font-bold uppercase transition ${
                    certMatch === m ? 'bg-[#007680] text-white' : 'text-[#968C83] hover:text-[#007680]'
                  }`}
                >
                  {m}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* KPIs */}
      <div className="grid shrink-0 grid-cols-2 gap-3 md:grid-cols-5">
        <Kpi label={`Sold volume (${unitLabel})`} value={fmt(totals.total)} sub={`${totals.lots} lots`} />
        <Kpi label="Cooperatives" value={selectedCoop ? '1' : String(coopAggs.length)} sub={scopeTitle} />
        <Kpi label={`Bought by Kenyacof (${unitLabel})`} value={fmt(totals.us)} sub={pct(totals.us, totals.total)} />
        <Kpi label={`Bought by others (${unitLabel})`} value={fmt(totals.others)} sub={pct(totals.others, totals.total)} />
        <Kpi label={`Supply chain / SKL (${unitLabel})`} value={fmt(totals.skl)} sub={`${pct(totals.skl, totals.total)} of volume`}
          highlight={sklUsShare !== null && (
            <div className={`text-base font-black uppercase leading-tight ${sklUsShare < 50 ? 'text-red-600' : 'text-green-600'}`}>
              {sklUsShare.toFixed(1)}% bought by Kenyacof
            </div>
          )}
        />
      </div>

      {/* Per-certificate table + chart */}
      <div
        className="grid shrink-0 gap-3"
        style={wide
          ? { gridTemplateColumns: 'minmax(0, 1.15fr) minmax(0, 0.85fr)', height: '34vh', minHeight: 240 }
          : { gridTemplateColumns: 'minmax(0, 1fr)' }}
      >
        <Panel
          className="min-h-0"
          style={wide ? undefined : { height: 260 }}
          title={`Volume by certificate — ${scopeTitle}`}
          subtitle="A lot with several certificates counts under each, so rows overlap."
        >
          <div className="min-h-0 flex-1 overflow-auto rounded-lg">
            <table className="w-full whitespace-nowrap text-left text-xs">
              <thead className="sticky top-0 z-10 bg-[#51534a] text-[10px] font-medium uppercase tracking-wider text-white">
                <tr>
                  <th className="px-3 py-1.5">Certificate</th>
                  <th className="px-3 py-1.5 text-right">Sold ({unitLabel})</th>
                  <th className="px-3 py-1.5 text-right">Supply chain</th>
                  <th className="px-3 py-1.5 text-right">SKL %</th>
                  <th className="px-3 py-1.5 text-right">Bought by us</th>
                  <th className="px-3 py-1.5 text-right">Bought by others</th>
                  <th className="px-3 py-1.5 text-right">Our share</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#D6D2C4]">
                {certAggs.map((a, i) => (
                  <tr key={a.cert} className={i % 2 === 0 ? 'bg-white' : 'bg-[#FCF7EA]'}>
                    <td className="px-3 py-1.5 font-bold text-[#007680]">{a.cert}</td>
                    <td className="px-3 py-1.5 text-right font-medium text-[#5B3427]">{fmt(a.total)}</td>
                    <td className="px-3 py-1.5 text-right">{fmt(a.skl)}</td>
                    <td className="px-3 py-1.5 text-right text-[#968C83]">{pct(a.skl, a.total)}</td>
                    <td className="px-3 py-1.5 text-right font-semibold text-[#007680]">{fmt(a.us)}</td>
                    <td className="px-3 py-1.5 text-right">{fmt(a.others)}</td>
                    <td className="px-3 py-1.5 text-right text-[#968C83]">{pct(a.us, a.total)}</td>
                  </tr>
                ))}
                {certAggs.length === 0 && (
                  <tr><td colSpan={7} className="py-6 text-center italic text-[#968C83]">No lots for this selection.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </Panel>

        <Panel
          className="min-h-0"
          style={wide ? undefined : { height: 300 }}
          title="Split"
          right={
            <div className="flex gap-1">
              {([['buyer', 'Us vs others'], ['skl', 'Supply chain'], ...(selectedCoop ? [['byBuyer', 'By buyer']] : [])] as [ChartView, string][]).map(([key, label]) => (
                <button
                  key={key}
                  onClick={() => setChartView(key)}
                  className={`rounded-full border px-2.5 py-0.5 text-[10px] font-bold transition ${
                    (chartView === key || (key === 'buyer' && chartView === 'byBuyer' && !selectedCoop))
                      ? 'border-[#007680] bg-[#007680] text-white'
                      : 'border-[#D6D2C4] bg-white text-[#968C83] hover:border-[#007680] hover:text-[#007680]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          }
        >
          <div className="relative min-h-0 flex-1" style={{ minHeight: 170 }}>
            <div className="absolute inset-0">
              <ResponsiveContainer width="100%" height="100%" minWidth={0} minHeight={0}>
                {chartView === 'byBuyer' && selectedCoop ? (
                  <BarChart data={byBuyerData} layout="vertical" margin={{ top: 4, right: 12, left: 4, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke="#E5E7EB" />
                    <XAxis type="number" tick={axisTick} tickLine={false} axisLine={false} />
                    <YAxis type="category" dataKey="name" width={110} interval={0} tick={axisTick} tickLine={false} axisLine={false} />
                    <Tooltip formatter={chartTooltip} />
                    <Bar dataKey="Volume" fill={OTHERS_COLOR} radius={[0, BAR_RADIUS, BAR_RADIUS, 0]}
                      shape={(p: any) => <rect x={p.x} y={p.y} width={Math.max(0, p.width)} height={p.height} rx={Math.min(BAR_RADIUS, p.height / 2)} fill={p.payload.isUs ? US_COLOR : OTHERS_COLOR} />} />
                  </BarChart>
                ) : (
                  <BarChart data={chartView === 'skl' ? sklSplitData : buyerSplitData} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#E5E7EB" />
                    <XAxis dataKey="name" tick={axisTick} tickLine={false} axisLine={false} interval={0} />
                    <YAxis tick={axisTick} tickLine={false} axisLine={false} width={48} tickFormatter={(v) => new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(v)} />
                    <Tooltip formatter={chartTooltip} />
                    <Legend wrapperStyle={{ fontSize: 11 }} />
                    {stackedBars}
                  </BarChart>
                )}
              </ResponsiveContainer>
            </div>
          </div>
        </Panel>
      </div>

      {/* Cooperatives list, or the selected cooperative's lots */}
      {selectedCoop ? (
        <Panel
          className="min-h-[220px] flex-1"
          title={`Lots — ${selectedCoop}`}
          subtitle={`${detailLots.length} confirmed lot(s) · ${season === 'ALL' ? 'all seasons' : season}`}
        >
          <div className="mb-2 flex shrink-0 items-center gap-2 self-start rounded-full bg-[#007680] py-1 pl-3 pr-1.5 text-xs font-bold text-white">
            {/* Don't repeat the word when the name already ends with it */}
            Showing data for {selectedCoop}{/co-?operative( society)?( ltd\.?| limited)?$/i.test(selectedCoop) ? '' : ' cooperative'}
            <button
              type="button"
              onClick={clearCoop}
              className="rounded-full p-0.5 hover:bg-white/25"
              aria-label="Show all cooperatives"
              title="Show all cooperatives"
            >
              <X size={13} />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-auto rounded-lg">
            <table className="w-full whitespace-nowrap text-left text-xs">
              <thead className="sticky top-0 z-10 bg-[#51534a] text-[10px] font-medium uppercase tracking-wider text-white">
                <tr>
                  <th className="px-3 py-1.5">Season</th>
                  <th className="px-3 py-1.5">Sale</th>
                  <th className="px-3 py-1.5">Lot</th>
                  <th className="px-3 py-1.5">Grower marks</th>
                  <th className="px-3 py-1.5">Grade</th>
                  <th className="px-3 py-1.5">Quality</th>
                  <th className="px-3 py-1.5 text-right">Weight ({unitLabel})</th>
                  <th className="px-3 py-1.5 text-right">Price (USD/50kg)</th>
                  <th className="px-3 py-1.5">Buyer</th>
                  <th className="px-3 py-1.5">Certifications</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#D6D2C4]">
                {detailLots.map((l, i) => (
                  <tr key={l.row.id} className={i % 2 === 0 ? 'bg-white' : 'bg-[#FCF7EA]'}>
                    <td className="px-3 py-1.5 text-[#968C83]">{l.row.season}</td>
                    <td className="px-3 py-1.5 font-bold text-[#007680]">{l.row.sale_number}</td>
                    <td className="px-3 py-1.5">{l.row.lot_number}</td>
                    <td className="max-w-[160px] truncate px-3 py-1.5" title={l.row.grower_marks || ''}>{l.row.grower_marks || '—'}</td>
                    <td className="px-3 py-1.5">{l.row.grade || '—'}</td>
                    <td className="px-3 py-1.5">{l.row.quality || '—'}</td>
                    <td className="px-3 py-1.5 text-right font-medium text-[#5B3427]">{fmt(l.kg)}</td>
                    <td className="px-3 py-1.5 text-right">{l.row.price_usd_50 != null ? num(l.row.price_usd_50).toFixed(2) : '—'}</td>
                    <td className={`px-3 py-1.5 ${l.isUs ? 'font-bold text-[#007680]' : ''}`}>{l.buyer}</td>
                    <td className="px-3 py-1.5">
                      <div className="flex flex-wrap gap-1">
                        {l.certs.length ? l.certs.map(c => <CertChip key={c.name} cert={c} />) : <span className="text-[#968C83]">—</span>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      ) : (
        <Panel
          className="min-h-[220px] flex-1"
          title="Cooperatives"
          subtitle={`${searchMatches.length} of ${coopAggs.length} · click a row to see that cooperative in detail`}
        >
          <div className="min-h-0 flex-1 overflow-auto rounded-lg">
            <table className="w-full whitespace-nowrap text-left text-xs">
              <thead className="sticky top-0 z-10 bg-[#51534a] text-[10px] font-medium uppercase tracking-wider text-white">
                <tr>
                  <th className="px-3 py-1.5">Cooperative</th>
                  <th className="px-3 py-1.5 text-right">Lots</th>
                  <th className="px-3 py-1.5 text-right">Sold ({unitLabel})</th>
                  <th className="px-3 py-1.5 text-right">Bought by us</th>
                  <th className="px-3 py-1.5 text-right">Bought by others</th>
                  <th className="px-3 py-1.5 text-right">Supply chain (SKL)</th>
                  <th className="px-3 py-1.5 text-right" aria-sort={perfSort === 'desc' ? 'descending' : perfSort === 'asc' ? 'ascending' : 'none'}>
                    <button
                      type="button"
                      onClick={cyclePerfSort}
                      className="inline-flex items-center gap-1 font-medium uppercase tracking-wider hover:text-[#A4DBE8]"
                      title="Volume bought by Kenyacof as a share of all certified volume the cooperative sold. Click to sort."
                    >
                      Supply chain performance
                      <span aria-hidden="true">{perfSort === 'desc' ? '▼' : perfSort === 'asc' ? '▲' : '↕'}</span>
                    </button>
                  </th>
                  <th className="px-3 py-1.5">Certificates</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#D6D2C4]">
                {sortedMatches.map((c, i) => (
                  <tr
                    key={c.name}
                    onClick={() => openCoop(c.name)}
                    className={`cursor-pointer transition-colors hover:bg-[#A4DBE8]/20 ${i % 2 === 0 ? 'bg-white' : 'bg-[#FCF7EA]'}`}
                  >
                    <td className="px-3 py-1.5 font-bold text-[#007680]">{c.name}</td>
                    <td className="px-3 py-1.5 text-right">{c.lots}</td>
                    <td className="px-3 py-1.5 text-right font-medium text-[#5B3427]">{fmt(c.total)}</td>
                    <td className="px-3 py-1.5 text-right font-semibold text-[#007680]">{fmt(c.us)}</td>
                    <td className="px-3 py-1.5 text-right">{fmt(c.others)}</td>
                    <td className="px-3 py-1.5 text-right">{fmt(c.skl)}</td>
                    <td className={`px-3 py-1.5 text-right font-bold ${c.total > 0 && Number(((c.us / c.total) * 100).toFixed(1)) >= 40 ? 'text-green-600' : 'text-red-600'}`}>{pct(c.us, c.total)}</td>
                    <td className="px-3 py-1.5 text-[#968C83]">{c.certs.join(', ') || '—'}</td>
                  </tr>
                ))}
                {searchMatches.length === 0 && (
                  <tr><td colSpan={8} className="py-6 text-center italic text-[#968C83]">No cooperative matches &ldquo;{search}&rdquo;.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </Panel>
      )}
    </div>
  );
}
