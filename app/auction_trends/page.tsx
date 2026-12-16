"use client";

import React, { useState } from 'react';
import { CheckCircle2, TrendingUp, Upload, X } from 'lucide-react';
import { AuctionConfirmationsUploadModal, AuctionConfirmationsResult } from '@/components/AuctionConfirmationsUploadModal';

type ToastState = { message: string; type: 'success' | 'error' } | null;

export default function AuctionTrendsPage() {
  const [showModal, setShowModal] = useState(false);
  const [toast, setToast] = useState<ToastState>(null);
  const [lastResult, setLastResult] = useState<AuctionConfirmationsResult | null>(null);

  const showToast = (message: string, type: 'success' | 'error') => {
    setToast({ message, type });
    setTimeout(() => setToast(null), 5000);
  };

  const handleUploaded = (result: AuctionConfirmationsResult) => {
    setLastResult(result);
    setShowModal(false);
    showToast(result.message || 'Auction confirmations uploaded.', 'success');
  };

  return (
    <div className="relative min-h-screen bg-[#f3f4f6] font-['Poppins'] text-[#374151]">
      <style jsx global>{`
        @import url('https://fonts.googleapis.com/css2?family=Poppins:wght@300;400;500;600;700&display=swap');
        body { font-family: 'Poppins', sans-serif; margin: 0; padding: 0; }
      `}</style>

      {toast && (
        <div className={`fixed bottom-6 right-6 p-4 rounded-xl shadow-2xl z-[100] font-bold text-sm flex items-center gap-3 ${toast.type === 'success' ? 'bg-[#0d9488] text-white' : 'bg-red-500 text-white'}`}>
          {toast.type === 'success' ? <CheckCircle2 className="w-5 h-5" /> : <X className="w-5 h-5" />}
          {toast.message}
        </div>
      )}

      {/* Header with the upload button in the top right corner */}
      <header className="flex items-center justify-between gap-4 px-6 py-4 bg-white border-b border-gray-200">
        <h1 className="text-xl font-bold text-gray-800 flex items-center gap-2">
          <TrendingUp className="w-5 h-5 text-[#0d9488]" /> Auction Trends
        </h1>
        <button
          onClick={() => setShowModal(true)}
          className="flex items-center gap-2 px-4 py-2 text-xs font-bold rounded-lg bg-[#0d9488] text-white hover:bg-[#0f766e] shadow-md transition-colors"
        >
          <Upload className="w-4 h-4" /> Upload Auction Confirmations
        </button>
      </header>

      <main className="p-6">
        {lastResult ? (
          <div className="max-w-xl bg-white rounded-2xl border border-gray-200 shadow-sm p-5 text-sm">
            <p className="font-bold text-gray-800 mb-1 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-[#0d9488]" /> Last upload
            </p>
            <p className="text-gray-600">{lastResult.message}</p>
            <p className="text-xs text-gray-500 mt-2">
              Catalogue {lastResult.catalogue_used ? 'used' : 'not provided'}.
            </p>
            {Array.isArray(lastResult.lots_without_quality) && lastResult.lots_without_quality.length > 0 && (
              <p className="text-xs text-amber-700 mt-2">
                {lastResult.lots_without_quality.length} lot(s) have no quality in the catalogue: {lastResult.lots_without_quality.join(', ')}
              </p>
            )}
          </div>
        ) : (
          <p className="text-sm text-gray-500">Use the button in the top right to upload a sale&apos;s auction confirmations.</p>
        )}
      </main>

      <AuctionConfirmationsUploadModal
        open={showModal}
        onClose={() => setShowModal(false)}
        onSuccess={handleUploaded}
      />
    </div>
  );
}
