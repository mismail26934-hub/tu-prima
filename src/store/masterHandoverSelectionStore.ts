"use client";

import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

const STORAGE_KEY = "tus-master-handover-selection-v1";
const MAX_IDS = 200;

function normalizeIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of raw) {
    const id = String(item || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= MAX_IDS) break;
  }
  return ids;
}

type State = {
  selectedJobIds: string[];
  toggleJob: (jobId: string, selected: boolean) => void;
  togglePage: (pageIds: string[], selected: boolean) => void;
  clear: () => void;
};

export const useMasterHandoverSelectionStore = create<State>()(
  persist(
    (set, get) => ({
      selectedJobIds: [],
      toggleJob: (jobId, selected) => {
        const id = String(jobId || "").trim();
        if (!id) return;
        const prev = get().selectedJobIds;
        if (selected) {
          if (prev.includes(id)) return;
          set({ selectedJobIds: normalizeIds([...prev, id]) });
          return;
        }
        set({ selectedJobIds: prev.filter((x) => x !== id) });
      },
      togglePage: (pageIds, selected) => {
        const page = normalizeIds(pageIds);
        const prev = get().selectedJobIds;
        if (!selected) {
          const drop = new Set(page);
          set({ selectedJobIds: prev.filter((id) => !drop.has(id)) });
          return;
        }
        set({ selectedJobIds: normalizeIds([...prev, ...page]) });
      },
      clear: () => set({ selectedJobIds: [] }),
    }),
    {
      name: STORAGE_KEY,
      storage: createJSONStorage(() => localStorage),
      partialize: (s) => ({ selectedJobIds: s.selectedJobIds }),
      merge: (persisted, current) => ({
        ...current,
        selectedJobIds: normalizeIds(
          (persisted as { selectedJobIds?: unknown } | null)?.selectedJobIds
        ),
      }),
    }
  )
);
