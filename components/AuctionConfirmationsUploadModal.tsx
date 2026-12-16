"use client";

import React, { useEffect, useState } from 'react';
import { Activity, FileSpreadsheet, FileText, Upload, X } from 'lucide-react';

const SEASON_PATTERN = /^\d{4}\/\d{2}$/;
const NEW_SEASON = '__new__';

export interface AuctionConfirmationsResult {
  message?: string;
  lots_saved?: number;
  catalogue_used?: boolean;
  lots_without_quality?: (string | number)[];
  season: string;
  sale_number: string;
}

interface Props {
  open: boolean;
  onClose: () => void;
  onSuccess: (result: AuctionConfirmationsResult) => void;
}

// Upload form for the Flask `/api/auction_confirmations` endpoint: season (existing or new), sale number,
// hedge, FOB, the Auction Confirmation CSV and an optional sale catalogue.
export function AuctionConfirmationsUploadModal({ open, onClose, onSuccess }: Props) {
  const [seasons, setSeasons] = useState<string[]>([]);
  const [seasonChoice, setSeasonChoice] = useState<string>('');   // an existing season, or NEW_SEASON
  const [customSeason, setCustomSeason] = useState('');
  const [saleNumber, setSaleNumber] = useState('');
  const [hedge, setHedge] = useState('');
  const [fob, setFob] = useState('');
  const [confirmationsFile, setConfirmationsFile] = useState<File | null>(null);
  const [catalogueFile, setCatalogueFile] = useState<File | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Season dropdown options come from the database; refreshed each time the modal opens.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/auction_seasons');
        const json = await res.json();
        if (cancelled) return;
        const list: string[] = json.seasons || [];
        setSeasons(list);
        setSeasonChoice(prev => prev || (list.length ? list[0] : NEW_SEASON));
      } catch {
        if (!cancelled) setSeasonChoice(prev => prev || NEW_SEASON);
      }
    })();
    return () => { cancelled = true; };
  }, [open]);

  if (!open) return null;

  const season = (seasonChoice === NEW_SEASON ? customSeason : seasonChoice).trim();
  const isValidNumber = (v: string) => v.trim() !== '' && Number.isFinite(Number(v));
  const canSubmit = !!season && !!saleNumber.trim() && isValidNumber(hedge) && isValidNumber(fob) && !!confirmationsFile && !isUploading;

  const resetForm = () => {
    setSaleNumber('');
    setHedge('');
    setFob('');
    setCustomSeason('');
    setConfirmationsFile(null);
    setCatalogueFile(null);
    setFormError(null);
  };

  const close = () => {
    if (isUploading) return;
    setFormError(null);
    onClose();
  };

  const handleUpload = async () => {
    setFormError(null);
    if (!season) return setFormError('Please select or key in a season.');
    if (seasonChoice === NEW_SEASON && !SEASON_PATTERN.test(season)) {
      return setFormError('Season should look like 2026/27.');
    }
    if (!saleNumber.trim()) return setFormError('Please key in the sale number.');
    if (!isValidNumber(hedge)) return setFormError('Please key in a valid hedge value.');
    if (!isValidNumber(fob)) return setFormError('Please key in a valid FOB value.');
    if (!confirmationsFile) return setFormError('Please attach the Auction Confirmation CSV.');

    const baseUrl = process.env.NEXT_PUBLIC_COBRA_MICROSERVICE_URL;
    if (!baseUrl) return setFormError('NEXT_PUBLIC_COBRA_MICROSERVICE_URL is not set.');

    const formData = new FormData();
    formData.append('sale_number', saleNumber.trim());
    formData.append('season', season);
    formData.append('hedge', hedge.trim());
    formData.append('fob', fob.trim());
    formData.append('confirmations_file', confirmationsFile);
    if (catalogueFile) formData.append('catalogue_file', catalogueFile);

    setIsUploading(true);
    try {
      const response = await fetch(`${baseUrl}/api/auction_confirmations`, { method: 'POST', body: formData });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        setFormError(result.error || `Upload failed (HTTP ${response.status}).`);
        return;
      }
      const uploadedSale = saleNumber.trim();
      if (!seasons.includes(season)) setSeasons(prev => [season, ...prev]);
      setSeasonChoice(season);
      resetForm();
      onSuccess({ ...result, season, sale_number: uploadedSale });
    } catch (err) {
      console.error('Auction confirmations upload error:', err);
      setFormError('Could not reach the Cobra service. Check that it is running and reachable.');
    } finally {
      setIsUploading(false);
    }
  };

  const fileInputClass =
    'w-full border border-gray-300 rounded-lg p-1.5 text-sm file:mr-3 file:py-1.5 file:px-3 file:rounded-md file:border-0 file:text-xs file:font-semibold file:bg-[#ccfbf1] file:text-[#0f766e] hover:file:bg-[#99f6e4] transition-all cursor-pointer';
  const fieldClass =
    'w-full bg-gray-50 border border-gray-300 rounded-lg px-3 py-2 text-sm font-semibold focus:outline-none focus:ring-1 focus:ring-[#0d9488] focus:border-[#0d9488] transition-colors';
  const labelClass = 'block text-xs font-bold text-gray-500 mb-1.5 uppercase tracking-wider';

  return (
    <div className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-[80] p-4" onClick={close}>
      <div className="bg-white rounded-3xl p-6 w-full max-w-md shadow-2xl max-h-[95vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        {isUploading ? (
          <div className="flex flex-col items-center justify-center py-10">
            <Activity className="w-12 h-12 text-[#0d9488] animate-spin mb-4" />
            <p className="font-bold text-gray-700">Uploading confirmations...</p>
            <p className="text-xs text-gray-500 mt-2 text-center">Processing the files and updating the database.</p>
          </div>
        ) : (
          <>
            <div className="flex items-start justify-between mb-4">
              <h3 className="text-lg font-bold flex items-center gap-2 text-gray-800">
                <Upload className="w-5 h-5 text-[#0d9488]" /> Upload Auction Confirmations
              </h3>
              <button onClick={close} className="p-1.5 rounded-md hover:bg-gray-100 text-gray-500 transition-colors" aria-label="Close">
                <X className="w-5 h-5" />
              </button>
            </div>

            <label className={labelClass}>Season</label>
            <select
              className={`${fieldClass} ${seasonChoice === NEW_SEASON ? 'mb-2' : 'mb-4'}`}
              value={seasonChoice}
              onChange={e => setSeasonChoice(e.target.value)}
            >
              {seasons.map(s => <option key={s} value={s}>{s}</option>)}
              <option value={NEW_SEASON}>Other / new season...</option>
            </select>
            {seasonChoice === NEW_SEASON && (
              <input
                type="text"
                placeholder="e.g. 2026/27"
                className={`${fieldClass} mb-4`}
                value={customSeason}
                onChange={e => setCustomSeason(e.target.value)}
              />
            )}

            <label className={labelClass}>Sale Number</label>
            <input
              type="text"
              placeholder="e.g. 10"
              className={`${fieldClass} mb-4`}
              value={saleNumber}
              onChange={e => setSaleNumber(e.target.value)}
            />

            <div className="grid grid-cols-2 gap-3 mb-4">
              <div>
                <label className={labelClass}>Hedge</label>
                <input
                  type="number"
                  step="any"
                  placeholder="e.g. 285.5"
                  className={fieldClass}
                  value={hedge}
                  onChange={e => setHedge(e.target.value)}
                />
              </div>
              <div>
                <label className={labelClass}>FOB</label>
                <input
                  type="number"
                  step="any"
                  placeholder="e.g. 310"
                  className={fieldClass}
                  value={fob}
                  onChange={e => setFob(e.target.value)}
                />
              </div>
            </div>

            <label className={`${labelClass} flex items-center gap-1.5`}>
              <FileText className="w-3.5 h-3.5" /> Auction Confirmation CSV <span className="text-red-500">*</span>
            </label>
            <input
              type="file"
              accept=".csv"
              key={confirmationsFile ? 'conf-set' : 'conf-empty'}
              onChange={e => setConfirmationsFile(e.target.files?.[0] || null)}
              className={`${fileInputClass} mb-4`}
            />

            <label className={`${labelClass} flex items-center gap-1.5`}>
              <FileSpreadsheet className="w-3.5 h-3.5" /> Sale Catalogue (Excel) <span className="font-medium normal-case tracking-normal text-gray-400">optional</span>
            </label>
            <input
              type="file"
              accept=".xlsx,.xls,.xlsm"
              key={catalogueFile ? 'cat-set' : 'cat-empty'}
              onChange={e => setCatalogueFile(e.target.files?.[0] || null)}
              className={fileInputClass}
            />
            <p className="text-[11px] text-gray-400 mt-1.5 mb-5">With a catalogue, each confirmed lot is given its quality.</p>

            {formError && (
              <div className="mb-4 rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs font-semibold text-red-700">
                {formError}
              </div>
            )}

            <div className="flex justify-end gap-2">
              <button
                className="px-4 py-2 text-xs font-bold text-gray-600 rounded-lg hover:bg-gray-100 transition-colors"
                onClick={close}
              >
                Cancel
              </button>
              <button
                className="px-4 py-2 text-xs font-bold rounded-lg bg-[#0d9488] text-white hover:bg-[#0f766e] shadow-md transition-colors disabled:opacity-50"
                onClick={handleUpload}
                disabled={!canSubmit}
              >
                Upload
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
