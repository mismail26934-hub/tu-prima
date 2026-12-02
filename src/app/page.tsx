'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useIsRestoring, useQueryClient } from '@tanstack/react-query';
import { signOut, useSession } from 'next-auth/react';
import type {
  AppUserPublic,
  Attendance,
  AttendanceStatus,
  Customer,
  JobPriorityRecord,
  JobTemplate,
  JobTemplateCategory,
  JobWithDetails,
  PartLoanStatus,
  Shift,
  Technician,
  TechnicianStatus,
  Unit,
  UserLevel,
  DashboardData,
} from '@/lib/types';
import {
  DEFAULT_JOB_PRIORITIES,
  USER_LEVELS,
  jobPriorityPillClass,
  normalizeJobPriority,
} from '@/lib/types';
import {
  canAccess,
  canAssignJob,
  canAssignTechnicians,
  canDelegateJob,
  canDeleteJobNotes,
  canEditStepEvidence,
  canCompleteStep,
  canManageActiveJob,
  canManageJobProgress,
  canOperateJobProgress,
  canReopenJob,
  canSetTechnicianPresence,
  canWriteJobNotes,
  technicianIdForUser,
} from '@/lib/permissions';
import {
  calcElapsedSec,
  calcStepElapsedSec,
  formatDuration,
} from '@/lib/duration';
import { remainToneFor } from '@/lib/remain-alert-sound';
import {
  assignedTechnicianIds,
  displayStepTechnicianIds,
  jobStepStdMinutes,
  stepTechnicianNames,
} from '@/lib/step-technicians';
import { downloadJobPdf } from '@/lib/job-pdf';
import {
  formatHandoverDate,
  normalizeShiftDateTime,
  nowDatetimeLocal,
  resolvePeriodLabel,
  shiftShortCode,
  toDatetimeLocalValue,
} from '@/lib/handover-form-format';
import { useAssignStore } from '@/store/assignStore';
import { useJobFormStore } from '@/store/jobFormStore';
import { useTechnicianBoardStore } from '@/store/technicianBoardStore';
import { useJobBoardStore } from '@/store/jobBoardStore';
import { useMasterHandoverSelectionStore } from '@/store/masterHandoverSelectionStore';
import {
  useDashboardFiltersStore,
  resolveJobOwnershipFilter,
  type JobSectionFilter,
  type JobPriorityFilter,
  type TechStatusFilter,
} from '@/store/dashboardFiltersStore';
import { useT } from '@/i18n/useT';
import {
  CloseIcon,
  EditIcon,
  ExportIcon,
  TrashIcon,
} from '@/components/ActionIcons';
import { BoardTopbar } from '@/components/BoardTopbar';
import { JobBackupPage } from '@/components/JobBackupPage';
import { JobHandoverColumnSettings } from '@/components/JobHandoverColumnSettings';
import { JobHandoverNotesTable } from '@/components/JobHandoverNotesTable';
import { MasterHandoverColumnSettings } from '@/components/MasterHandoverColumnSettings';
import { MasterHandoverTable } from '@/components/MasterHandoverTable';
import { SearchIcon } from '@/components/SearchIcon';
import { RemainAlertWatcher } from '@/components/RemainAlertWatcher';
import { TechnicianCard } from '@/components/TechnicianCard';
import {
  ActiveJobSlider,
  ActiveJobSliderToggle,
} from '@/components/ActiveJobSlider';
import { SliderActiveStepScroll } from '@/components/SliderActiveStepScroll';
import { SearchableSelect } from '@/components/SearchableSelect';
import { StepPhotoPicker } from '@/components/StepPhotoPicker';
import { StepNotePdfPicker } from '@/components/StepNotePdfPicker';
import { api } from '@/lib/api';
import { isBrowserOnline, isNetworkError } from '@/lib/offline/network';
import { listCachedForemen } from '@/lib/offline/optimistic';
import { queryKeys } from '@/lib/query-keys';
import {
  firstStepThumbUrl,
  stepHasPhoto,
  stepPhotoCount,
} from '@/lib/step-photo-url';
import { MAX_JOB_PHOTOS } from '@/lib/job-photo-url';
import {
  attachStepNotes,
  formatStepNoteAt,
  hydrateStepNotes,
  stepHasNote,
} from '@/lib/step-notes';
import { newEntityId } from '@/lib/offline/ids';
import { stepPhotoDisplayUrl } from '@/lib/offline/step-photo-preview';
import type { StepPhotoDraft } from '@/lib/step-photo-client';
import { compressAvatarFile } from '@/lib/step-photo-client';
import type { StepNotePdfDraft } from '@/lib/step-note-file-client';
import { useDashboard } from '@/hooks/useDashboard';
import {
  readCachedSession,
  writeCachedSession,
  type CachedSession,
} from '@/lib/offline/session-cache';
import {
  readBoardSnapshot,
  writeBoardSnapshot,
} from '@/lib/offline/board-snapshot';
import {
  useCustomers,
  useJobPriorities,
  useMasterTemplates,
  useShifts,
  useTemplateSummaries,
  useTechnicianUserCandidates,
  useUsers,
  useForemen,
} from '@/hooks/useMasterQueries';
import {
  useJobActionMutation,
  useWorkshopClient,
} from '@/hooks/useWorkshopClient';
import {
  useActiveJobsSlider,
  useAssignTechnicianPool,
  useJobsList,
  useTechniciansList,
} from '@/hooks/useBoardLists';
import {
  useJobDeepLink,
  deepLinkScrollKey,
  peekDeepLinkScrollKey,
  markDeepLinkScrolled,
  clearDeepLinkScroll,
} from '@/hooks/useJobDeepLink';

type Modal =
  | null
  | { type: 'create' }
  | { type: 'edit'; job: JobWithDetails }
  | { type: 'assign'; job: JobWithDetails }
  | {
      type: 'tech-status';
      tech: Technician;
      nextStatus: Exclude<TechnicianStatus, 'busy'>;
    }
  | { type: 'cancel-job'; job: JobWithDetails }
  | { type: 'delete-job'; job: JobWithDetails }
  | { type: 'pause-job'; job: JobWithDetails }
  | { type: 'resume-job'; job: JobWithDetails }
  | { type: 'start-job'; job: JobWithDetails }
  | {
      type: 'start-steps';
      job: JobWithDetails;
      steps: JobWithDetails['steps'];
    }
  | {
      type: 'start-next-step';
      job: JobWithDetails;
      step: JobWithDetails['steps'][0];
    }
  | {
      type: 'complete-step';
      job: JobWithDetails;
      step: JobWithDetails['steps'][0];
    }
  | {
      type: 'step-technicians';
      job: JobWithDetails;
      step: JobWithDetails['steps'][0];
    }
  | { type: 'step-note'; job: JobWithDetails; step: JobWithDetails['steps'][0] }
  | {
      type: 'step-photo';
      job: JobWithDetails;
      step: JobWithDetails['steps'][0];
    }
  | { type: 'print-pdf'; job: JobWithDetails }
  | { type: 'complete-job'; job: JobWithDetails }
  | { type: 'delegate-job'; job: JobWithDetails }
  | { type: 'reopen-job'; job: JobWithDetails }
  | {
      type: 'handover-to';
      job: JobWithDetails;
      target: 'draft' | { key: string };
      current: string;
      currentUserId: string;
    }
  | {
      type: 'handover-delete';
      job: JobWithDetails;
      handoverKey: string;
      handoverId?: string;
      order: number;
      title: string;
    }
  | {
      type: 'part-loan-delete';
      job: JobWithDetails;
      loanKey: string;
      loanId?: string;
      order: number;
      part_name: string;
    }
  | { type: 'confirm-assign'; job: JobWithDetails; techIds: string[] }
  | { type: 'units' }
  | {
      type: 'unit-import-preview';
      rows: Array<{
        row: number;
        code: string;
        name: string;
        serial_number: string;
        active: '' | '1' | '0';
        ok: boolean;
        action: 'create' | 'update' | 'skip';
        error?: string;
      }>;
      okCount: number;
      errorCount: number;
      selected: Record<number, boolean>;
    }
  | {
      type: 'unit-form';
      mode: 'create' | 'edit';
      unit?: Unit;
    }
  | { type: 'delete-unit'; unit: Unit }
  | { type: 'customers' }
  | {
      type: 'customer-form';
      mode: 'create' | 'edit';
      item?: Customer;
    }
  | { type: 'delete-customer'; item: Customer }
  | { type: 'shifts' }
  | {
      type: 'shift-form';
      mode: 'create' | 'edit';
      item?: Shift;
    }
  | { type: 'delete-shift'; item: Shift }
  | { type: 'priorities' }
  | {
      type: 'priority-form';
      mode: 'create' | 'edit';
      item?: JobPriorityRecord;
    }
  | { type: 'delete-priority'; item: JobPriorityRecord }
  | { type: 'templates' }
  | {
      type: 'template-form';
      mode: 'create' | 'edit';
      template?: JobTemplate;
    }
  | {
      type: 'delete-template';
      template: JobTemplate;
      permanent: boolean;
    }
  | {
      type: 'template-import-preview';
      rows: Array<{
        row: number;
        sheet: 'Templates' | 'Steps';
        excelRow: number;
        id: string;
        category: string;
        name: string;
        active: '' | '1' | '0';
        stepCount: number;
        ok: boolean;
        action: 'create' | 'update' | 'skip';
        error?: string;
        steps: Array<{
          phase?: string;
          name: string;
          order?: number;
          man_power?: number;
          std_minutes?: number;
        }>;
      }>;
      okCount: number;
      errorCount: number;
      selected: Record<number, boolean>;
    }
  | { type: 'techs' }
  | {
      type: 'tech-import-preview';
      rows: Array<{
        row: number;
        name: string;
        sn: string;
        badge_id: string;
        email: string;
        phone: string;
        status: '' | 'available' | 'offline';
        shift_name: string;
        shift_id: string;
        ok: boolean;
        action: 'create' | 'update' | 'skip';
        error?: string;
      }>;
      okCount: number;
      errorCount: number;
      selected: Record<number, boolean>;
    }
  | {
      type: 'tech-form';
      mode: 'create' | 'edit';
      tech?: Technician & { shift_id?: string; shift_name?: string };
    }
  | { type: 'delete-tech'; tech: Technician }
  | { type: 'attendance' }
  | {
      type: 'attendance-form';
      mode: 'create' | 'edit';
      row?: Attendance;
    }
  | { type: 'delete-attendance'; row: Attendance }
  | { type: 'users' }
  | {
      type: 'user-form';
      mode: 'create' | 'edit';
      user?: AppUserPublic;
    }
  | {
      type: 'user-import-preview';
      rows: Array<{
        row: number;
        username: string;
        password: string;
        name: string;
        email: string;
        phone: string;
        level: string;
        shift_name: string;
        shift_id: string;
        active: '' | '1' | '0';
        ok: boolean;
        action: 'create' | 'update' | 'skip';
        error?: string;
      }>;
      okCount: number;
      errorCount: number;
      selected: Record<number, boolean>;
    }
  | { type: 'delete-user'; user: AppUserPublic }
  | { type: 'change-password' }
  | { type: 'edit-profile' }
  | { type: 'logout' }
  | { type: 'settings' }
  | { type: 'backups' }
  | { type: 'export-jobs' }
  | { type: 'export-jobs-confirm' }
  | { type: 'handovers' }
  | { type: 'handover-form-export' }
  | { type: 'handover-form'; job: JobWithDetails }
  | { type: 'handover-plan-mp'; job: JobWithDetails }
  | { type: 'handover-next-crew'; job: JobWithDetails }
  | { type: 'handover-now-crew'; job: JobWithDetails }
  | { type: 'handover-prev-mp'; job: JobWithDetails }
  | {
      type: 'handover-pick-steps';
      job: JobWithDetails;
      field: 'progress' | 'handover';
      selectedIds: string[];
    }
  | {
      type: 'process-alert';
      title: string;
      message: string;
      phase: 'loading' | 'success' | 'error';
    };

type HandoverFormDraft = {
  title: string;
  shift_date: string;
  from_name: string;
  from_user_id: string;
  to_name: string;
  to_user_id: string;
  note: string;
  progress_text: string;
  handover_text: string;
  plan_technician_ids: string[];
  next_crew_technician_ids: string[];
  now_crew_technician_ids: string[];
  prev_mp_technician_ids: string[];
  header_shift_code: string;
  header_next_shift_code: string;
  header_period: string;
  done: boolean;
};

/** Select value for Now/Next Shift from master shift (short code when possible). */
function handoverShiftSelectValue(s: Pick<Shift, 'name' | 'code'>): string {
  const label = String(s.name || s.code || '').trim();
  return shiftShortCode(label) || label;
}

/** Map a stored/default label onto a master-shift select value. */
function matchHandoverShiftSelectValue(raw: string, shifts: Shift[]): string {
  const v = String(raw || '').trim();
  if (!v) return '';
  const short = shiftShortCode(v) || v;
  const found = shifts.find((s) => {
    const opt = handoverShiftSelectValue(s);
    const name = String(s.name || '').trim();
    const code = String(s.code || '').trim();
    return (
      opt.toLowerCase() === short.toLowerCase() ||
      opt.toLowerCase() === v.toLowerCase() ||
      name.toLowerCase() === v.toLowerCase() ||
      code.toLowerCase() === v.toLowerCase()
    );
  });
  return found ? handoverShiftSelectValue(found) : short;
}

function activeNavForModal(modal: Modal): string | null {
  if (!modal) return null;
  switch (modal.type) {
    case 'settings':
      return 'settings';
    case 'techs':
    case 'tech-form':
    case 'tech-import-preview':
    case 'delete-tech':
    case 'tech-status':
      return 'techs';
    case 'users':
    case 'user-form':
    case 'user-import-preview':
    case 'delete-user':
      return 'users';
    case 'units':
    case 'unit-form':
    case 'unit-import-preview':
    case 'delete-unit':
      return 'units';
    case 'customers':
    case 'customer-form':
    case 'delete-customer':
      return 'customers';
    case 'shifts':
    case 'shift-form':
    case 'delete-shift':
      return 'shifts';
    case 'priorities':
    case 'priority-form':
    case 'delete-priority':
      return 'priorities';
    case 'templates':
    case 'template-form':
    case 'template-import-preview':
    case 'delete-template':
      return 'templates';
    case 'attendance':
    case 'attendance-form':
    case 'delete-attendance':
      return 'attendance';
    case 'export-jobs':
    case 'export-jobs-confirm':
      return 'export';
    case 'handovers':
    case 'handover-form-export':
    case 'handover-form':
    case 'handover-plan-mp':
    case 'handover-next-crew':
    case 'handover-now-crew':
    case 'handover-prev-mp':
    case 'handover-pick-steps':
    case 'handover-to':
      return 'handoverForm';
    case 'backups':
      return 'backup';
    case 'create':
      return 'new-job';
    default:
      return null;
  }
}

const HIDE_TECH_PANEL_KEY = 'tus-hide-tech-panel';
const HIDE_JOB_PANEL_KEY = 'tus-hide-job-panel';
const REFRESH_SHIMMER_KEY = 'tu-prima-refresh-shimmer';
/** Keep shimmer visible long enough to read, even when cache answers instantly. */
const REFRESH_SHIMMER_MIN_MS = 750;

function isBrowserReloadNavigation(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (sessionStorage.getItem(REFRESH_SHIMMER_KEY) === '1') {
      sessionStorage.removeItem(REFRESH_SHIMMER_KEY);
      return true;
    }
  } catch {
    /* ignore */
  }
  const nav = performance.getEntriesByType('navigation')[0] as
    | PerformanceNavigationTiming
    | undefined;
  return nav?.type === 'reload';
}

function readBoolFlag(key: string, fallback = false): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw == null) return fallback;
    return raw === '1' || raw === 'true';
  } catch {
    return fallback;
  }
}

function writeBoolFlag(key: string, value: boolean) {
  try {
    localStorage.setItem(key, value ? '1' : '0');
  } catch {
    /* ignore */
  }
}

function userDisplayName(u: { name?: string; username: string }): string {
  return (u.name || '').trim() || u.username;
}

function jobTemplateCategoryLabel(
  category: JobTemplateCategory | string
): string {
  if (category === 'engine') return 'Component Engine';
  if (category === 'goh') return 'GOH';
  return 'Component Non Engine (Transmisi)';
}

function StatusPill({ status }: { status: string }) {
  return (
    <span className='pill'>
      <span className={`dot ${status}`} />
      {status.replace('_', ' ')}
    </span>
  );
}

function LiveTimer({ job }: { job: JobWithDetails }) {
  // Start at 0 so SSR and first client paint match (avoid Date.now hydration mismatch).
  const [sec, setSec] = useState(0);
  useEffect(() => {
    setSec(calcElapsedSec(job));
    if (!['in_progress', 'paused'].includes(job.status)) return;
    const id = setInterval(() => setSec(calcElapsedSec(job)), 1000);
    return () => clearInterval(id);
  }, [job]);
  return <div className='timer'>{formatDuration(sec)}</div>;
}

/** Remaining vs estimate; card tone from remaining % of estimate. */
function RemainingTimerCard({ job }: { job: JobWithDetails }) {
  const t = useT();
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    setElapsed(calcElapsedSec(job));
    if (!['in_progress', 'paused'].includes(job.status)) return;
    const id = setInterval(() => setElapsed(calcElapsedSec(job)), 1000);
    return () => clearInterval(id);
  }, [job]);

  const estimateSec = Math.max(0, Number(job.estimated_minutes || 0) * 60);
  const remainingSec = estimateSec - elapsed;
  const remainingPct =
    estimateSec > 0 ? (Math.max(0, remainingSec) / estimateSec) * 100 : 0;
  const tone = remainToneFor(estimateSec, remainingSec, remainingPct);

  const value =
    remainingSec >= 0
      ? formatDuration(remainingSec)
      : `-${formatDuration(Math.abs(remainingSec))}`;

  const pctLabel =
    estimateSec <= 0
      ? '—'
      : remainingSec >= 0
      ? `${remainingPct.toFixed(1)}%`
      : '0.0%';

  const shouldPulse =
    job.status !== 'done' && job.status !== 'cancelled' && tone !== 'green';

  return (
    <div
      className={`remain-card remain-card--${tone}${
        shouldPulse ? ' remain-card--pulse' : ''
      }`}
      title={
        estimateSec > 0
          ? t('job.remainTitleTip', {
              pct: Math.max(0, remainingPct).toFixed(1),
              minutes: job.estimated_minutes,
              minUnit: t('common.minutes'),
            })
          : t('job.remainNoEstimate')
      }
    >
      <span className='remain-card-label'>{t('job.remainTitle')}</span>
      <span className='remain-card-value'>{value}</span>
      <span className='remain-card-pct'>
        {pctLabel} {t('common.remainingPct')}
      </span>
    </div>
  );
}

function StepDuration({
  step,
  running,
  stdMinutes,
}: {
  step: JobWithDetails['steps'][0];
  running: boolean;
  stdMinutes: number;
}) {
  const t = useT();
  const [sec, setSec] = useState(0);
  useEffect(() => {
    setSec(calcStepElapsedSec(step));
    if (!running || step.status !== 'in_progress') return;
    const id = setInterval(() => setSec(calcStepElapsedSec(step)), 1000);
    return () => clearInterval(id);
  }, [step, running]);
  if (step.status === 'pending')
    return <span style={{ color: 'var(--muted)' }}>—</span>;

  const stdSec = Math.max(0, Number(stdMinutes || 0) * 60);
  const remainingSec = stdSec - sec;
  const remainingPct =
    stdSec > 0 ? (Math.max(0, remainingSec) / stdSec) * 100 : 0;
  const stdLabelMinutes = Math.max(0, Math.round(Number(stdMinutes) || 0));

  // Hijau: sisa ≥50% · Oranye: 20% < sisa < 50% · Merah: sisa ≤20% atau overtime
  let tone: 'green' | 'orange' | 'red' | null = null;
  if (stdSec > 0) {
    if (remainingSec <= 0 || remainingPct <= 20) tone = 'red';
    else if (remainingPct >= 50) tone = 'green';
    else tone = 'orange';
  }

  return (
    <span
      className={
        tone ? `step-duration step-duration--${tone}` : 'step-duration'
      }
      title={
        stdSec > 0
          ? remainingSec >= 0
            ? t('job.stpRemainTip', {
                pct: remainingPct.toFixed(1),
                minutes: stdLabelMinutes,
                minUnit: t('common.minutes'),
              })
            : t('job.stpOverTip', {
                minutes: stdLabelMinutes,
                minUnit: t('common.minutes'),
              })
          : undefined
      }
    >
      {formatDuration(sec)}
    </span>
  );
}

function PanelToggleIcon({ collapsed }: { collapsed: boolean }) {
  return collapsed ? (
    <svg
      width='18'
      height='18'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='2.5'
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      <path d='M6 9l6 6 6-6' />
    </svg>
  ) : (
    <svg
      width='18'
      height='18'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='2.5'
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      <path d='M18 15l-6-6-6 6' />
    </svg>
  );
}

function NewJobPlusIcon() {
  return (
    <svg
      className='panel-new-job-icon'
      width='18'
      height='18'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='2.5'
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      <path d='M12 5v14M5 12h14' />
    </svg>
  );
}

type StatIconKind =
  | 'available'
  | 'busy'
  | 'offline'
  | 'active'
  | 'queue'
  | 'done';

function StatIcon({ kind }: { kind: StatIconKind }) {
  const common = {
    width: 18,
    height: 18,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2.2,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true as const,
  };
  switch (kind) {
    case 'available':
      return (
        <svg {...common}>
          <path d='M20 6L9 17l-5-5' />
        </svg>
      );
    case 'busy':
      return (
        <svg {...common}>
          <circle cx='12' cy='12' r='9' />
          <path d='M12 7v5l3 2' />
        </svg>
      );
    case 'offline':
      return (
        <svg {...common}>
          <circle cx='12' cy='8' r='3.2' />
          <path d='M5.5 19c1.4-3 3.6-4.5 6.5-4.5S17.1 16 18.5 19' />
          <path d='M4 4l16 16' />
        </svg>
      );
    case 'active':
      return (
        <svg {...common}>
          <path d='M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z' />
        </svg>
      );
    case 'queue':
      return (
        <svg {...common}>
          <path d='M8 6h13M8 12h13M8 18h13' />
          <path d='M3 6h.01M3 12h.01M3 18h.01' />
        </svg>
      );
    case 'done':
      return (
        <svg {...common}>
          <path d='M22 11.08V12a10 10 0 1 1-5.93-9.14' />
          <path d='M22 4L12 14.01l-3-3' />
        </svg>
      );
  }
}

function BusyOverlay({ label = 'Memproses...' }: { label?: string }) {
  return (
    <div className='modal-loading' role='status' aria-live='polite'>
      <span className='spinner' aria-hidden='true' />
      <span>{label}</span>
    </div>
  );
}

function ShimmerBlock({ className = '' }: { className?: string }) {
  return (
    <span className={`shimmer-block ${className}`.trim()} aria-hidden='true' />
  );
}

function NavAccountShimmer({
  label,
  withAlerts = true,
}: {
  label: string;
  withAlerts?: boolean;
}) {
  return (
    <div
      className='nav-session-shimmer'
      role='status'
      aria-live='polite'
      aria-busy='true'
    >
      <span className='sr-only'>{label}</span>
      {withAlerts ? (
        <>
          <ShimmerBlock className='shimmer-block--nav-icon' />
          <ShimmerBlock className='shimmer-block--nav-icon' />
        </>
      ) : null}
      <span className='nav-account-shimmer' aria-hidden='true'>
        <span className='nav-user'>
          <ShimmerBlock className='shimmer-block--nav-name' />
          <ShimmerBlock className='shimmer-block--nav-level' />
        </span>
        <ShimmerBlock className='shimmer-block--nav-avatar' />
      </span>
    </div>
  );
}

function DashboardShimmer({ label }: { label: string }) {
  return (
    <div
      className='dashboard-shimmer'
      role='status'
      aria-live='polite'
      aria-busy='true'
    >
      <span className='sr-only'>{label}</span>
      <div className='summary-wrap ds-grid' aria-hidden='true'>
        {[0, 1].map((group) => (
          <section
            key={group}
            className={`summary-group${
              group === 0 ? ' ds-span-board-start' : ' ds-span-board-end'
            }`}
          >
            <ShimmerBlock className='shimmer-block--title' />
            <div className='summary'>
              {[0, 1, 2].map((i) => (
                <div key={i} className='stat shimmer-stat'>
                  <ShimmerBlock className='shimmer-block--label' />
                  <ShimmerBlock className='shimmer-block--value' />
                </div>
              ))}
            </div>
          </section>
        ))}
      </div>
      <div className='grid ds-grid' aria-hidden='true'>
        {[0, 1].map((panel) => (
          <section
            key={panel}
            className={`panel shimmer-panel${
              panel === 0 ? ' ds-span-board-start' : ' ds-span-board-end'
            }`}
          >
            <div className='shimmer-panel-head'>
              <ShimmerBlock className='shimmer-block--heading' />
              <ShimmerBlock className='shimmer-block--search' />
            </div>
            <div className='shimmer-list'>
              {[0, 1, 2, 3, 4].map((row) => (
                <div key={row} className='shimmer-card'>
                  <ShimmerBlock className='shimmer-block--line shimmer-block--line-lg' />
                  <ShimmerBlock className='shimmer-block--line' />
                  <ShimmerBlock className='shimmer-block--line shimmer-block--line-sm' />
                </div>
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}

function BusyLabel({
  busy,
  idle,
  pending = 'Memproses...',
}: {
  busy: boolean;
  idle: string;
  pending?: string;
}) {
  if (!busy) return <>{idle}</>;
  return (
    <span className='btn-busy'>
      <span className='spinner spinner--sm' aria-hidden='true' />
      {pending}
    </span>
  );
}

/** Build page list clamped to ≤5 slots: 1 2 3 4 … N | 1 … C … N | 1 … N-3…N */
function getPagerItems(current: number, total: number): Array<number | '…'> {
  if (total <= 5) {
    return Array.from({ length: total }, (_, i) => i + 1);
  }
  const items: Array<number | '…'> = [];
  const pushUnique = (n: number | '…') => {
    if (items[items.length - 1] !== n) items.push(n);
  };

  if (current <= 3) {
    for (let i = 1; i <= 4; i++) pushUnique(i);
    pushUnique('…');
    pushUnique(total);
  } else if (current >= total - 2) {
    pushUnique(1);
    pushUnique('…');
    for (let i = total - 3; i <= total; i++) pushUnique(i);
  } else {
    pushUnique(1);
    pushUnique('…');
    pushUnique(current);
    pushUnique('…');
    pushUnique(total);
  }
  return items;
}

function Pager({
  page,
  totalPages,
  onChange,
  compact = false,
}: {
  page: number;
  totalPages: number;
  onChange: (page: number) => void;
  /** Narrow columns: prev / n of total / next (no page chips). */
  compact?: boolean;
}) {
  if (totalPages <= 1) return null;
  const items = compact ? null : getPagerItems(page, totalPages);
  return (
    <div className={`pager${compact ? ' pager--compact' : ''}`}>
      <button
        type='button'
        className='btn pager-nav'
        disabled={page <= 1}
        onClick={() => onChange(page - 1)}
        aria-label='Halaman sebelumnya'
        title='Prev'
      >
        <svg
          width='14'
          height='14'
          viewBox='0 0 24 24'
          fill='none'
          stroke='currentColor'
          strokeWidth='2.5'
          strokeLinecap='round'
          strokeLinejoin='round'
          aria-hidden='true'
        >
          <path d='M15 18l-6-6 6-6' />
        </svg>
      </button>
      {compact ? (
        <span className='pager-meta' aria-live='polite'>
          {page} / {totalPages}
        </span>
      ) : (
        <div className='pager-pages'>
          {items!.map((item, idx) =>
            item === '…' ? (
              <span
                key={`e-${idx}`}
                className='pager-ellipsis'
                aria-hidden='true'
              >
                …
              </span>
            ) : (
              <button
                key={item}
                type='button'
                className={`btn pager-page${item === page ? ' is-active' : ''}`}
                aria-current={item === page ? 'page' : undefined}
                onClick={() => onChange(item)}
              >
                {item}
              </button>
            )
          )}
        </div>
      )}
      <button
        type='button'
        className='btn pager-nav'
        disabled={page >= totalPages}
        onClick={() => onChange(page + 1)}
        aria-label='Halaman berikutnya'
        title='Next'
      >
        <svg
          width='14'
          height='14'
          viewBox='0 0 24 24'
          fill='none'
          stroke='currentColor'
          strokeWidth='2.5'
          strokeLinecap='round'
          strokeLinejoin='round'
          aria-hidden='true'
        >
          <path d='M9 18l6-6-6-6' />
        </svg>
      </button>
    </div>
  );
}

/** Prev/next pager for large archive lists (keyset cursor, no page jump). */
function ArchivePager({
  page,
  total,
  totalPages,
  hasNext,
  onPrev,
  onNext,
}: {
  page: number;
  total: number;
  totalPages: number;
  hasNext: boolean;
  onPrev: () => void;
  onNext: () => void;
}) {
  if (total <= 0) return null;
  if (totalPages <= 1 && !hasNext && page <= 1) return null;
  return (
    <div className='pager pager--compact'>
      <button
        type='button'
        className='btn pager-nav'
        disabled={page <= 1}
        onClick={onPrev}
        aria-label='Halaman sebelumnya'
        title='Prev'
      >
        <svg
          width='14'
          height='14'
          viewBox='0 0 24 24'
          fill='none'
          stroke='currentColor'
          strokeWidth='2.5'
          strokeLinecap='round'
          strokeLinejoin='round'
          aria-hidden='true'
        >
          <path d='M15 18l-6-6 6-6' />
        </svg>
      </button>
      <span className='pager-meta' aria-live='polite'>
        {page} / {totalPages} · {total} job
      </span>
      <button
        type='button'
        className='btn pager-nav'
        disabled={!hasNext}
        onClick={onNext}
        aria-label='Halaman berikutnya'
        title='Next'
      >
        <svg
          width='14'
          height='14'
          viewBox='0 0 24 24'
          fill='none'
          stroke='currentColor'
          strokeWidth='2.5'
          strokeLinecap='round'
          strokeLinejoin='round'
          aria-hidden='true'
        >
          <path d='M9 18l6-6-6-6' />
        </svg>
      </button>
    </div>
  );
}

function MetaIcon({ children }: { children: string }) {
  return (
    <span className='meta-icon' aria-hidden>
      {children}
    </span>
  );
}

function PersonIcon({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='2'
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      <path d='M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2' />
      <circle cx='12' cy='7' r='4' />
    </svg>
  );
}

function AccountAvatar({ url, size = 28 }: { url: string; size?: number }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [url]);
  if (!url || failed) {
    return (
      <span
        className='nav-avatar'
        style={{
          width: size,
          height: size,
          display: 'grid',
          placeItems: 'center',
        }}
      >
        <PersonIcon size={Math.max(14, Math.round(size * 0.55))} />
      </span>
    );
  }
  return (
    <img
      className='nav-avatar'
      src={url}
      alt=''
      width={size}
      height={size}
      onError={() => setFailed(true)}
    />
  );
}

export default function HomePage() {
  const t = useT();
  const {
    data: session,
    status: sessionStatus,
    update: updateSession,
  } = useSession();
  const isLoggedIn = sessionStatus === 'authenticated';
  const [cachedUser, setCachedUser] = useState<CachedSession['user'] | null>(
    null
  );
  const [sessionWaitTimedOut, setSessionWaitTimedOut] = useState(false);
  useEffect(() => {
    setCachedUser(readCachedSession()?.user ?? null);
  }, []);
  useEffect(() => {
    if (sessionStatus !== 'loading') {
      setSessionWaitTimedOut(false);
      return;
    }
    const timer = setTimeout(() => setSessionWaitTimedOut(true), 1200);
    return () => clearTimeout(timer);
  }, [sessionStatus]);
  const sessionPending =
    sessionStatus === 'loading' && !sessionWaitTimedOut && !cachedUser;
  const cachedLevel = String(cachedUser?.level || '');
  const sessionShimmerWithAlerts =
    cachedLevel === 'foreman' || cachedLevel === 'teknisi' || !cachedUser;
  const userLevel: UserLevel | 'guest' = (() => {
    const raw = String(session?.user?.level || 'guest');
    if ((USER_LEVELS as readonly string[]).includes(raw)) {
      return raw as UserLevel;
    }
    return 'guest';
  })();
  const userId = String(session?.user?.id || '');
  const showNavAlerts = userLevel === 'foreman' || userLevel === 'teknisi';
  const [myTechnicianId, setMyTechnicianId] = useState('');
  const canJobCreate = canAccess(userLevel, 'job', 'create');
  const canJobUpdate = canAccess(userLevel, 'job', 'update');
  const canJobDelete = canAccess(userLevel, 'job', 'delete');
  const canJobAssign = canAssignJob(userLevel);
  const canJobProgress = canManageJobProgress(userLevel);
  const canJobReopen = canReopenJob(userLevel);
  const canUserRead = canAccess(userLevel, 'user', 'read');
  const canUserCreate = canAccess(userLevel, 'user', 'create');
  const canUserUpdate = canAccess(userLevel, 'user', 'update');
  const canUserDelete = canAccess(userLevel, 'user', 'delete');
  const canTechRead = canAccess(userLevel, 'technician', 'read');
  const canTechCreate = canAccess(userLevel, 'technician', 'create');
  const canTechUpdate = canAccess(userLevel, 'technician', 'update');
  const canSetTechPresence = canSetTechnicianPresence(userLevel);
  const canTechDelete = canAccess(userLevel, 'technician', 'delete');
  const canUnitRead = canAccess(userLevel, 'unit', 'read');
  const canUnitCreate = canAccess(userLevel, 'unit', 'create');
  const canUnitUpdate = canAccess(userLevel, 'unit', 'update');
  const canUnitDelete = canAccess(userLevel, 'unit', 'delete');
  const canCustomerRead = canAccess(userLevel, 'customer', 'read');
  const canCustomerCreate = canAccess(userLevel, 'customer', 'create');
  const canCustomerUpdate = canAccess(userLevel, 'customer', 'update');
  const canCustomerDelete = canAccess(userLevel, 'customer', 'delete');
  const canShiftRead = canAccess(userLevel, 'shift', 'read');
  const canShiftCreate = canAccess(userLevel, 'shift', 'create');
  const canShiftUpdate = canAccess(userLevel, 'shift', 'update');
  const canShiftDelete = canAccess(userLevel, 'shift', 'delete');
  const canPriorityRead = canAccess(userLevel, 'priority', 'read');
  const canPriorityCreate = canAccess(userLevel, 'priority', 'create');
  const canPriorityUpdate = canAccess(userLevel, 'priority', 'update');
  const canPriorityDelete = canAccess(userLevel, 'priority', 'delete');
  const canTemplateRead = canAccess(userLevel, 'template', 'read');
  const canTemplateCreate = canAccess(userLevel, 'template', 'create');
  const canTemplateUpdate = canAccess(userLevel, 'template', 'update');
  const canTemplateDelete = canAccess(userLevel, 'template', 'delete');
  const canAttendanceCreate = canAccess(userLevel, 'attendance', 'create');
  const canAttendanceUpdate = canAccess(userLevel, 'attendance', 'update');
  const canAttendanceDelete = canAccess(userLevel, 'attendance', 'delete');

  function jobAssigneeCount(job: JobWithDetails): number {
    return job.technicians?.length ?? 0;
  }

  function canManageJob(job: JobWithDetails): boolean {
    return canManageActiveJob(userLevel, userId, job, jobAssigneeCount(job));
  }

  function canAssignForJob(job: JobWithDetails): boolean {
    return canAssignTechnicians(userLevel, userId, job, jobAssigneeCount(job));
  }

  function canProgressForJob(job: JobWithDetails): boolean {
    return canOperateJobProgress(userLevel, userId, job, jobAssigneeCount(job));
  }

  function actorTechnicianIdForJob(job: JobWithDetails): string {
    return (
      myTechnicianId ||
      technicianIdForUser(userId, job.technicians || []) ||
      technicianIdForUser(userId, job.technician_index || [])
    );
  }

  function canEvidenceForStep(
    job: JobWithDetails,
    step: JobWithDetails['steps'][0]
  ): boolean {
    return canEditStepEvidence(
      userLevel,
      userId,
      job,
      step,
      assignedTechnicianIds(job),
      actorTechnicianIdForJob(job),
      jobAssigneeCount(job)
    );
  }

  function canCompleteForStep(
    job: JobWithDetails,
    step: JobWithDetails['steps'][0]
  ): boolean {
    return canCompleteStep(
      userLevel,
      userId,
      job,
      step,
      assignedTechnicianIds(job),
      actorTechnicianIdForJob(job),
      jobAssigneeCount(job)
    );
  }

  function canNotesWriteForJob(job: JobWithDetails): boolean {
    if (job.from_archive) return false;
    return canWriteJobNotes(
      userLevel,
      userId,
      job,
      assignedTechnicianIds(job),
      actorTechnicianIdForJob(job),
      jobAssigneeCount(job)
    );
  }

  function canNotesDeleteForJob(job: JobWithDetails): boolean {
    if (job.from_archive) return false;
    return canDeleteJobNotes(userLevel, userId, job, jobAssigneeCount(job));
  }

  function canDelegateForJob(job: JobWithDetails): boolean {
    return (
      canDelegateJob(userLevel, userId, job) && Boolean(job.assigned_by_user_id)
    );
  }

  function canDeleteForJob(job: JobWithDetails): boolean {
    return canJobDelete && canManageJob(job);
  }

  const displayName = session?.user?.name || session?.user?.email || '';
  const [error, setError] = useState('');
  const [modal, setModal] = useState<Modal>(null);
  const modalJob =
    modal && 'job' in modal ? (modal as { job: JobWithDetails }).job : null;
  const modalProgressOk = modalJob ? canProgressForJob(modalJob) : false;
  const modalEvidenceOk =
    modalJob && modal && 'step' in modal
      ? canEvidenceForStep(
          modalJob,
          (modal as { step: JobWithDetails['steps'][0] }).step
        )
      : false;
  const modalCompleteOk =
    modal?.type === 'complete-step'
      ? canCompleteForStep(modal.job, modal.step)
      : false;
  const modalManageOk = modalJob ? canManageJob(modalJob) : false;
  const [busy, setBusy] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [exportForm, setExportForm] = useState<{
    scope: 'active' | 'queue';
    dateField: 'created' | 'started' | 'completed';
    dateFrom: string;
    dateTo: string;
  }>({
    scope: 'active',
    dateField: 'created',
    dateFrom: '',
    dateTo: '',
  });
  const [handoverFormDate, setHandoverFormDate] = useState(() =>
    new Date().toISOString().slice(0, 10)
  );
  /** Editable Hadir header overrides for export (Shift | Date | Period). */
  const [handoverFormShiftCode, setHandoverFormShiftCode] = useState('');
  const [handoverFormNextShiftCode, setHandoverFormNextShiftCode] =
    useState('');
  const [handoverFormPeriod, setHandoverFormPeriod] = useState('');
  const [handoverFormHeaderLoading, setHandoverFormHeaderLoading] =
    useState(false);
  const [handoversMasterQ, setHandoversMasterQ] = useState('');
  const [handoversMasterQDraft, setHandoversMasterQDraft] = useState('');
  const [handoversMasterPage, setHandoversMasterPage] = useState(1);
  const [handoverFormFromMaster, setHandoverFormFromMaster] = useState(false);
  const handoversMasterSelectedIds = useMasterHandoverSelectionStore(
    (s) => s.selectedJobIds
  );
  /** When set, export includes only these job unit rows. */
  const [handoverFormExportJobIds, setHandoverFormExportJobIds] = useState<
    string[]
  >([]);
  const [handoverFormEditor, setHandoverFormEditor] = useState<{
    jobId: string;
    mode: 'create' | 'edit';
    handoverId?: string;
    draft: HandoverFormDraft;
  } | null>(null);
  const [planMpDraft, setPlanMpDraft] = useState('');
  const [planMpQuery, setPlanMpQuery] = useState('');
  const [planMpPage, setPlanMpPage] = useState(1);
  /** Staging selection while Plan M/P modal is open. */
  const [planMpStagingIds, setPlanMpStagingIds] = useState<string[]>([]);
  const [nextCrewDraft, setNextCrewDraft] = useState('');
  const [nextCrewQuery, setNextCrewQuery] = useState('');
  const [nextCrewPage, setNextCrewPage] = useState(1);
  /** Staging selection while Next Crew modal is open. */
  const [nextCrewStagingIds, setNextCrewStagingIds] = useState<string[]>([]);
  const [nowCrewDraft, setNowCrewDraft] = useState('');
  const [nowCrewQuery, setNowCrewQuery] = useState('');
  const [nowCrewPage, setNowCrewPage] = useState(1);
  /** Staging selection while Now Crew modal is open. */
  const [nowCrewStagingIds, setNowCrewStagingIds] = useState<string[]>([]);
  const [prevMpDraft, setPrevMpDraft] = useState('');
  const [prevMpQuery, setPrevMpQuery] = useState('');
  const [prevMpPage, setPrevMpPage] = useState(1);
  /** Staging selection while Prev M/P modal is open. */
  const [prevMpStagingIds, setPrevMpStagingIds] = useState<string[]>([]);
  const [delegateForemanId, setDelegateForemanId] = useState('');
  const [foremanOptions, setForemanOptions] = useState<AppUserPublic[]>([]);
  const [handoverRecipientOptions, setHandoverRecipientOptions] = useState<
    AppUserPublic[]
  >([]);
  /** Foreman/teknisi (+ inactive) with shift_name for Master Handover Crew/Next Crew. */
  const [handoverShiftLookup, setHandoverShiftLookup] = useState<
    Array<AppUserPublic & { shift_name?: string }>
  >([]);
  const [handoverToQuery, setHandoverToQuery] = useState('');
  const [handoverToPage, setHandoverToPage] = useState(1);
  const [handoverToLoading, setHandoverToLoading] = useState(false);
  const [assignPickerPage, setAssignPickerPage] = useState(1);
  const [theme, setTheme] = useState<'light' | 'dark'>('dark');
  const [unitForm, setUnitForm] = useState({
    code: '',
    name: '',
    serial_number: '',
    active: '1',
  });
  const [priorityForm, setPriorityForm] = useState({
    code: '',
    name: '',
    sort_order: '10',
    active: '1',
  });
  const [customerForm, setCustomerForm] = useState({
    code: '',
    name: '',
    active: '1',
  });
  const [shiftForm, setShiftForm] = useState({
    name: '',
    active: '1',
  });
  const [unitDraft, setUnitDraft] = useState('');
  const [unitQuery, setUnitQuery] = useState('');
  const [unitImportMsg, setUnitImportMsg] = useState('');
  const customersModalOpen =
    modal?.type === 'customers' ||
    modal?.type === 'customer-form' ||
    modal?.type === 'delete-customer';
  const shiftsModalOpen =
    modal?.type === 'shifts' ||
    modal?.type === 'shift-form' ||
    modal?.type === 'delete-shift';
  const handoversMasterOpen =
    modal?.type === 'handovers' ||
    (handoverFormFromMaster &&
      (modal?.type === 'handover-form' ||
        modal?.type === 'handover-form-export' ||
        modal?.type === 'process-alert' ||
        modal?.type === 'handover-plan-mp' ||
        modal?.type === 'handover-next-crew' ||
        modal?.type === 'handover-now-crew' ||
        modal?.type === 'handover-prev-mp' ||
        modal?.type === 'handover-pick-steps' ||
        modal?.type === 'handover-to'));
  const prioritiesModalOpen =
    modal?.type === 'priorities' ||
    modal?.type === 'priority-form' ||
    modal?.type === 'delete-priority';
  const templatesModalOpen =
    modal?.type === 'templates' ||
    modal?.type === 'template-form' ||
    modal?.type === 'delete-template' ||
    modal?.type === 'template-import-preview';
  const usersModalOpen =
    modal?.type === 'users' ||
    modal?.type === 'user-form' ||
    modal?.type === 'user-import-preview' ||
    modal?.type === 'delete-user';
  const formMode = useJobFormStore((s) => s.form.mode);
  const formCategory = useJobFormStore((s) => s.form.category);

  const persistRestoring = useIsRestoring();
  const [restoreGaveUp, setRestoreGaveUp] = useState(false);
  const [clientReady, setClientReady] = useState(false);
  const [dashLoadGaveUp, setDashLoadGaveUp] = useState(false);
  const [snapDash, setSnapDash] = useState<DashboardData | undefined>();
  const [refreshShimmer, setRefreshShimmer] = useState(false);
  const refreshShimmerStartedAt = useRef(0);
  useEffect(() => {
    void useDashboardFiltersStore.persist.rehydrate();
    setSnapDash(readBoardSnapshot()?.dashboard);
    setClientReady(true);
  }, []);
  useEffect(() => {
    if (!persistRestoring) {
      setRestoreGaveUp(false);
      return;
    }
    const timer = setTimeout(() => setRestoreGaveUp(true), 800);
    return () => clearTimeout(timer);
  }, [persistRestoring]);
  const {
    data: queryData,
    error: dashboardError,
    isFetching: dashboardFetching,
  } = useDashboard();
  useEffect(() => {
    if (queryData) {
      setSnapDash(queryData);
      writeBoardSnapshot({ dashboard: queryData });
      setDashLoadGaveUp(false);
      return;
    }
    const timer = setTimeout(() => setDashLoadGaveUp(true), 1000);
    return () => clearTimeout(timer);
  }, [queryData]);
  const data = queryData ?? snapDash;
  const {
    invalidateDashboard,
    invalidateTemplates,
    invalidateUsers,
    fetchTemplate,
  } = useWorkshopClient();
  const jobActionMutation = useJobActionMutation();
  const queryClient = useQueryClient();

  const startRefreshShimmer = useCallback(() => {
    refreshShimmerStartedAt.current = Date.now();
    setRefreshShimmer(true);
  }, []);

  const stopRefreshShimmer = useCallback(() => {
    const elapsed = Date.now() - refreshShimmerStartedAt.current;
    const wait = Math.max(0, REFRESH_SHIMMER_MIN_MS - elapsed);
    window.setTimeout(() => setRefreshShimmer(false), wait);
  }, []);

  useLayoutEffect(() => {
    if (!isBrowserReloadNavigation()) return;
    startRefreshShimmer();
  }, [startRefreshShimmer]);

  useEffect(() => {
    if (!refreshShimmer) return;
    if (dashboardFetching) return;
    const elapsed = Date.now() - refreshShimmerStartedAt.current;
    const wait = Math.max(0, REFRESH_SHIMMER_MIN_MS - elapsed);
    const timer = setTimeout(() => setRefreshShimmer(false), wait);
    return () => clearTimeout(timer);
  }, [refreshShimmer, dashboardFetching, queryData]);

  const refreshDashboard = useCallback(() => {
    startRefreshShimmer();
    void (async () => {
      try {
        await invalidateDashboard();
        await queryClient.refetchQueries({
          queryKey: queryKeys.dashboard,
          type: 'active',
        });
      } catch {
        /* keep showing shimmer until min duration */
      } finally {
        stopRefreshShimmer();
      }
    })();
  }, [
    invalidateDashboard,
    queryClient,
    startRefreshShimmer,
    stopRefreshShimmer,
  ]);
  const { data: masterTemplatesRes, isLoading: templatesMasterLoading } =
    useMasterTemplates(canTemplateRead && templatesModalOpen);
  const { data: activePrioritiesRes } = useJobPriorities(false, true);
  const { data: masterPrioritiesRes, isLoading: prioritiesMasterLoading } =
    useJobPriorities(true, canPriorityRead && prioritiesModalOpen);
  const { data: activeCustomersRes } = useCustomers(false, true);
  const { data: masterCustomersRes, isLoading: customersMasterLoading } =
    useCustomers(true, canCustomerRead && customersModalOpen);
  const shiftsForUserForm = usersModalOpen && userLevel === 'superuser';
  const needShiftsForHandoverHeader =
    modal?.type === 'handover-form' ||
    modal?.type === 'handover-form-export' ||
    Boolean(handoverFormEditor);
  const { data: masterShiftsRes, isLoading: shiftsMasterLoading } = useShifts(
    Boolean(shiftsModalOpen || shiftsForUserForm),
    (canShiftRead && shiftsModalOpen) ||
      shiftsForUserForm ||
      (isLoggedIn && needShiftsForHandoverHeader)
  );
  const catalogPriorities = activePrioritiesRes?.priorities?.length
    ? activePrioritiesRes.priorities
    : DEFAULT_JOB_PRIORITIES;
  const masterPriorities = masterPrioritiesRes?.priorities || [];
  const catalogCustomers = activeCustomersRes?.customers || [];
  const masterCustomers = masterCustomersRes?.customers || [];
  const masterShifts = masterShiftsRes?.shifts || [];
  const handoverShiftSelectOptions = useMemo(() => {
    const active = masterShifts.filter((s) => s.active === '1');
    const byValue = new Map<string, { value: string; label: string }>();
    for (const s of active) {
      const value = handoverShiftSelectValue(s);
      if (!value || byValue.has(value)) continue;
      byValue.set(value, { value, label: String(s.name || s.code || value) });
    }
    return [...byValue.values()].sort((a, b) =>
      a.label.localeCompare(b.label, 'id')
    );
  }, [masterShifts]);
  const masterTemplates = masterTemplatesRes?.templates || [];
  const { data: appUsers = [], isLoading: usersLoading } = useUsers(
    usersModalOpen && userLevel === 'superuser'
  );
  const { data: foremanPicker = [], isLoading: foremenLoading } = useForemen(
    modal?.type === 'tech-form'
  );
  const {
    data: technicianCandidatesRes,
    isLoading: technicianCandidatesLoading,
    error: technicianCandidatesError,
  } = useTechnicianUserCandidates(
    modal?.type === 'tech-form' && modal.mode === 'create'
  );
  const technicianUserCandidates = technicianCandidatesRes?.users || [];
  const technicianCandidatesAvailable =
    technicianCandidatesRes?.available_count ?? 0;
  const { data: templateSummariesRes, isFetching: templatesLoading } =
    useTemplateSummaries(formCategory || undefined);
  const templateSummaries = templateSummariesRes?.templates || [];
  const [templateForm, setTemplateForm] = useState<{
    category: JobTemplateCategory;
    name: string;
    active: string;
    steps: Array<{
      id?: string;
      phase: string;
      name: string;
      order: number;
      man_power: number;
      std_minutes: number;
    }>;
  }>({
    category: 'engine',
    name: '',
    active: '1',
    steps: [{ phase: '', name: '', order: 1, man_power: 1, std_minutes: 60 }],
  });
  const [templateCloneId, setTemplateCloneId] = useState('');
  const [templateDraft, setTemplateDraft] = useState('');
  const [templateQuery, setTemplateQuery] = useState('');
  const [templateCategoryFilter, setTemplateCategoryFilter] = useState<
    '' | JobTemplateCategory
  >('');
  const [templateMasterPage, setTemplateMasterPage] = useState(1);
  const [templateImportMsg, setTemplateImportMsg] = useState('');
  const [techForm, setTechForm] = useState({
    user_id: '',
    name: '',
    sn: '',
    badge_id: '',
    email: '',
    phone: '',
    shift_name: '',
    status: 'available' as Exclude<TechnicianStatus, 'busy'>,
    superior_user_id: '',
  });
  const [masterTechDraft, setMasterTechDraft] = useState('');
  const [masterTechQuery, setMasterTechQuery] = useState('');
  const [techImportMsg, setTechImportMsg] = useState('');
  const [userImportMsg, setUserImportMsg] = useState('');
  const [userForm, setUserForm] = useState({
    username: '',
    password: '',
    name: '',
    email: '',
    phone: '',
    level: 'teknisi' as UserLevel,
    shift_id: '',
    active: '1',
  });
  const [masterUserDraft, setMasterUserDraft] = useState('');
  const [masterUserQuery, setMasterUserQuery] = useState('');
  const [passwordForm, setPasswordForm] = useState({
    currentPassword: '',
    newPassword: '',
    confirmPassword: '',
  });
  const [passwordChangeMsg, setPasswordChangeMsg] = useState('');
  const [profileForm, setProfileForm] = useState({
    name: '',
    email: '',
    phone: '',
  });
  const [profileChangeMsg, setProfileChangeMsg] = useState('');
  const [profilePhotoUrl, setProfilePhotoUrl] = useState('');
  const [profilePhotoDraft, setProfilePhotoDraft] = useState<{
    previewUrl: string;
    base64: string;
    mime: string;
  } | null>(null);
  const [profilePhotoRemoved, setProfilePhotoRemoved] = useState(false);
  const profilePhotoInputRef = useRef<HTMLInputElement>(null);
  const [avatarUrl, setAvatarUrl] = useState('');
  const [hideTechPanel, setHideTechPanel] = useState(false);
  const [hideJobPanel, setHideJobPanel] = useState(false);

  useEffect(() => {
    if (!isLoggedIn || !userId) {
      setAvatarUrl('');
      setMyTechnicianId('');
      return;
    }
    let cancelled = false;
    void api<AppUserPublic>('/api/account/profile')
      .then((me) => {
        if (cancelled) return;
        setAvatarUrl(me.photo_url || '');
        setMyTechnicianId(me.technician_id || '');
      })
      .catch(() => {
        if (cancelled) return;
        setAvatarUrl('');
        setMyTechnicianId('');
      });
    return () => {
      cancelled = true;
    };
  }, [isLoggedIn, userId]);

  useEffect(() => {
    if (!canJobAssign || !isBrowserOnline()) return;
    void queryClient.prefetchQuery({
      queryKey: queryKeys.foremen,
      queryFn: () => api<AppUserPublic[]>('/api/users/foremen'),
      staleTime: 60_000,
    });
  }, [canJobAssign, queryClient]);

  useEffect(() => {
    const open = modal != null;
    document.documentElement.classList.toggle('modal-open', open);
    return () => {
      document.documentElement.classList.remove('modal-open');
    };
  }, [modal]);

  useEffect(() => {
    if (sessionPending) return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('manage') !== 'backup') return;
    params.delete('manage');
    const next = params.toString();
    window.history.replaceState(null, '', next ? `/?${next}` : '/');
    if (userLevel !== 'superuser') return;
    setModal({ type: 'backups' });
  }, [sessionPending, userLevel]);

  function openUnitCreate() {
    setUnitForm({ code: '', name: '', serial_number: '', active: '1' });
    setModal({ type: 'unit-form', mode: 'create' });
  }

  function openUnitEdit(unit: Unit) {
    setUnitForm({
      code: unit.code,
      name: unit.name,
      serial_number: unit.serial_number || '',
      active: unit.active,
    });
    setModal({ type: 'unit-form', mode: 'edit', unit });
  }

  async function saveUnit() {
    if (modal?.type !== 'unit-form') return;
    setBusy(true);
    setError('');
    try {
      if (modal.mode === 'create') {
        const unitCode = unitForm.code.trim();
        await api('/api/units', {
          method: 'POST',
          body: JSON.stringify({
            code: unitForm.code,
            name: unitForm.name,
            serial_number: unitForm.serial_number,
          }),
        });
        setUnitDraft(unitCode);
        setUnitQuery(unitCode);
        setUnitMasterPage(1);
      } else if (modal.unit) {
        await api(`/api/units/${modal.unit.id}`, {
          method: 'PATCH',
          body: JSON.stringify(unitForm),
        });
      }
      setModal({ type: 'units' });
      await invalidateDashboard();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal simpan unit');
    } finally {
      setBusy(false);
    }
  }

  function prioritySelectOptions(current?: string): JobPriorityRecord[] {
    const list = [...catalogPriorities];
    const code = normalizeJobPriority(current);
    if (code && !list.some((p) => p.code === code)) {
      const extra = masterPriorities.find((p) => p.code === code);
      list.push(
        extra || {
          id: '',
          code,
          name: code,
          sort_order: 999,
          active: '0',
        }
      );
    }
    return list;
  }

  function priorityLabel(code: string): string {
    const wanted = normalizeJobPriority(code);
    const found =
      catalogPriorities.find((p) => p.code === wanted) ||
      masterPriorities.find((p) => p.code === wanted);
    return found?.name || wanted;
  }

  function openCustomerCreate() {
    setCustomerForm({ code: '', name: '', active: '1' });
    setModal({ type: 'customer-form', mode: 'create' });
  }

  function openCustomerEdit(item: Customer) {
    setCustomerForm({
      code: item.code,
      name: item.name,
      active: item.active,
    });
    setModal({ type: 'customer-form', mode: 'edit', item });
  }

  async function invalidateCustomers() {
    await queryClient.invalidateQueries({ queryKey: queryKeys.customers.all });
    await invalidateDashboard();
  }

  async function saveCustomer() {
    if (modal?.type !== 'customer-form') return;
    setBusy(true);
    setError('');
    try {
      if (modal.mode === 'create') {
        await api('/api/customers', {
          method: 'POST',
          body: JSON.stringify({
            code: customerForm.code,
            name: customerForm.name,
            active: customerForm.active,
          }),
        });
      } else if (modal.item) {
        await api(`/api/customers/${modal.item.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            code: customerForm.code,
            name: customerForm.name,
            active: customerForm.active,
          }),
        });
      }
      setModal({ type: 'customers' });
      await invalidateCustomers();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal simpan customer');
    } finally {
      setBusy(false);
    }
  }

  async function confirmDeleteCustomer() {
    if (modal?.type !== 'delete-customer') return;
    setBusy(true);
    setError('');
    try {
      await api(`/api/customers/${modal.item.id}`, { method: 'DELETE' });
      setModal({ type: 'customers' });
      await invalidateCustomers();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal hapus customer');
    } finally {
      setBusy(false);
    }
  }

  function openShiftCreate() {
    setShiftForm({ name: '', active: '1' });
    setModal({ type: 'shift-form', mode: 'create' });
  }

  function openShiftEdit(item: Shift) {
    setShiftForm({
      name: item.name,
      active: item.active,
    });
    setModal({ type: 'shift-form', mode: 'edit', item });
  }

  async function invalidateShifts() {
    await queryClient.invalidateQueries({ queryKey: queryKeys.shifts.all });
    await invalidateDashboard();
  }

  async function saveShift() {
    if (modal?.type !== 'shift-form') return;
    setBusy(true);
    setError('');
    try {
      if (modal.mode === 'create') {
        await api('/api/shifts', {
          method: 'POST',
          body: JSON.stringify({
            name: shiftForm.name,
            active: shiftForm.active,
          }),
        });
      } else if (modal.item) {
        await api(`/api/shifts/${modal.item.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            name: shiftForm.name,
            active: shiftForm.active,
          }),
        });
      }
      setModal({ type: 'shifts' });
      await invalidateShifts();
      await invalidateTechnicianLists();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal simpan shift');
    } finally {
      setBusy(false);
    }
  }

  async function confirmDeleteShift() {
    if (modal?.type !== 'delete-shift') return;
    setBusy(true);
    setError('');
    try {
      await api(`/api/shifts/${modal.item.id}`, { method: 'DELETE' });
      setModal({ type: 'shifts' });
      await invalidateShifts();
      await invalidateTechnicianLists();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal hapus shift');
    } finally {
      setBusy(false);
    }
  }

  function openPriorityCreate() {
    setPriorityForm({ code: '', name: '', sort_order: '10', active: '1' });
    setModal({ type: 'priority-form', mode: 'create' });
  }

  function openPriorityEdit(item: JobPriorityRecord) {
    setPriorityForm({
      code: item.code,
      name: item.name,
      sort_order: String(item.sort_order || 10),
      active: item.active,
    });
    setModal({ type: 'priority-form', mode: 'edit', item });
  }

  async function invalidatePriorities() {
    await queryClient.invalidateQueries({ queryKey: queryKeys.priorities.all });
    await invalidateDashboard();
  }

  async function savePriority() {
    if (modal?.type !== 'priority-form') return;
    setBusy(true);
    setError('');
    try {
      if (modal.mode === 'create') {
        await api('/api/job-priorities', {
          method: 'POST',
          body: JSON.stringify({
            code: priorityForm.code,
            name: priorityForm.name,
            sort_order: Number(priorityForm.sort_order) || undefined,
            active: priorityForm.active,
          }),
        });
      } else if (modal.item) {
        await api(`/api/job-priorities/${modal.item.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            name: priorityForm.name,
            sort_order: Number(priorityForm.sort_order) || undefined,
            active: priorityForm.active,
          }),
        });
      }
      setModal({ type: 'priorities' });
      await invalidatePriorities();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal simpan prioritas');
    } finally {
      setBusy(false);
    }
  }

  async function confirmDeletePriority() {
    if (modal?.type !== 'delete-priority') return;
    setBusy(true);
    setError('');
    try {
      await api(`/api/job-priorities/${modal.item.id}`, { method: 'DELETE' });
      setModal({ type: 'priorities' });
      await invalidatePriorities();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal hapus prioritas');
    } finally {
      setBusy(false);
    }
  }

  async function confirmDeleteUnit() {
    if (modal?.type !== 'delete-unit') return;
    setBusy(true);
    setError('');
    try {
      await api(`/api/units/${modal.unit.id}`, { method: 'DELETE' });
      setModal({ type: 'units' });
      await invalidateDashboard();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal hapus unit');
    } finally {
      setBusy(false);
    }
  }

  async function importUnitsFile(file: File) {
    setBusy(true);
    setError('');
    setUnitImportMsg('');
    try {
      const formData = new FormData();
      formData.append('file', file);
      const result = await api<{
        rows: Array<{
          row: number;
          code: string;
          name: string;
          serial_number: string;
          active: '' | '1' | '0';
          ok: boolean;
          action: 'create' | 'update' | 'skip';
          error?: string;
        }>;
        okCount: number;
        errorCount: number;
      }>('/api/units/import', { method: 'POST', body: formData });
      const selected: Record<number, boolean> = {};
      for (const row of result.rows) {
        if (row.ok) selected[row.row] = true;
      }
      setModal({
        type: 'unit-import-preview',
        rows: result.rows,
        okCount: result.okCount,
        errorCount: result.errorCount,
        selected,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Import unit gagal');
    } finally {
      setBusy(false);
    }
  }

  async function commitUnitImportPreview() {
    if (modal?.type !== 'unit-import-preview') return;
    const rows = modal.rows
      .filter((r) => r.ok && modal.selected[r.row])
      .map((r) => ({
        code: r.code,
        name: r.name,
        serial_number: r.serial_number,
        active: r.active,
        action:
          r.action === 'update' ? ('update' as const) : ('create' as const),
      }));
    if (!rows.length) {
      setError('Pilih minimal satu baris OK untuk diimpor');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await api<{
        imported: number;
        updated: number;
        skipped: string[];
      }>('/api/units/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rows }),
      });
      setUnitImportMsg(
        `Import OK: ${result.imported} baru, ${result.updated} diupdate` +
          (result.skipped.length
            ? ` · ${result.skipped.length} baris dilewati`
            : '')
      );
      setModal({ type: 'units' });
      await invalidateDashboard();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Import unit gagal');
    } finally {
      setBusy(false);
    }
  }

  function openTemplatesMaster() {
    setTemplateDraft('');
    setTemplateQuery('');
    setTemplateCategoryFilter('');
    setTemplateMasterPage(1);
    setTemplateImportMsg('');
    setError('');
    setModal({ type: 'templates' });
  }

  function blankTemplateSteps() {
    return [{ phase: '', name: '', order: 1, man_power: 1, std_minutes: 60 }];
  }

  function openTemplateCreate() {
    setTemplateCloneId('');
    setTemplateForm({
      category: 'engine',
      name: '',
      active: '1',
      steps: blankTemplateSteps(),
    });
    setModal({ type: 'template-form', mode: 'create' });
  }

  function openTemplateEdit(template: JobTemplate) {
    setTemplateCloneId('');
    setTemplateForm({
      category: template.category,
      name: template.name,
      active: template.active || '1',
      steps: (template.steps || [])
        .slice()
        .sort((a, b) => a.order - b.order)
        .map((s) => ({
          id: s.id,
          phase: s.phase || '',
          name: s.name,
          order: s.order,
          man_power: Number(s.man_power) || 0,
          std_minutes: Number(s.std_minutes) || 0,
        })),
    });
    setModal({ type: 'template-form', mode: 'edit', template });
  }

  async function applyTemplateClone(sourceId: string) {
    setTemplateCloneId(sourceId);
    if (!sourceId) {
      setTemplateForm((prev) => ({ ...prev, steps: blankTemplateSteps() }));
      return;
    }
    setBusy(true);
    setError('');
    try {
      const tpl = await fetchTemplate(sourceId, true);
      setTemplateForm((prev) => ({
        ...prev,
        category: tpl.category,
        name: prev.name || `${tpl.name} (copy)`,
        steps: (tpl.steps || [])
          .slice()
          .sort((a, b) => a.order - b.order)
          .map((s, i) => ({
            phase: s.phase || '',
            name: s.name,
            order: i + 1,
            man_power: Number(s.man_power) || 0,
            std_minutes: Number(s.std_minutes) || 0,
          })),
      }));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal salin template');
    } finally {
      setBusy(false);
    }
  }

  async function saveTemplate() {
    if (modal?.type !== 'template-form') return;
    setBusy(true);
    setError('');
    try {
      const payload = {
        category: templateForm.category,
        name: templateForm.name,
        active: templateForm.active,
        steps: templateForm.steps.map((s, i) => ({
          id: s.id,
          phase: s.phase,
          name: s.name,
          order: s.order || i + 1,
          man_power: s.man_power,
          std_minutes: s.std_minutes,
        })),
      };
      if (modal.mode === 'create') {
        const templateName = templateForm.name.trim();
        await api('/api/job-templates', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        setTemplateDraft(templateName);
        setTemplateQuery(templateName);
        setTemplateMasterPage(1);
      } else if (modal.template) {
        await api(`/api/job-templates/${modal.template.id}`, {
          method: 'PATCH',
          body: JSON.stringify(payload),
        });
      }
      setModal({ type: 'templates' });
      await invalidateTemplates();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal simpan template');
    } finally {
      setBusy(false);
    }
  }

  async function confirmDeleteTemplate() {
    if (modal?.type !== 'delete-template') return;
    setBusy(true);
    setError('');
    const tpl = modal.template;
    const permanent = modal.permanent;
    try {
      if (permanent) {
        await api(`/api/job-templates/${tpl.id}`, { method: 'DELETE' });
      } else {
        await api(`/api/job-templates/${tpl.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            category: tpl.category,
            name: tpl.name,
            active: '0',
            steps: tpl.steps,
          }),
        });
      }
      setModal({ type: 'templates' });
      await invalidateTemplates();
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : permanent
          ? 'Gagal hapus template'
          : 'Gagal nonaktifkan template'
      );
    } finally {
      setBusy(false);
    }
  }

  async function importTemplatesFile(file: File) {
    setBusy(true);
    setError('');
    setTemplateImportMsg('');
    try {
      const formData = new FormData();
      formData.append('file', file);
      const result = await api<{
        rows: Array<{
          row: number;
          sheet: 'Templates' | 'Steps';
          excelRow: number;
          id: string;
          category: string;
          name: string;
          active: '' | '1' | '0';
          stepCount: number;
          ok: boolean;
          action: 'create' | 'update' | 'skip';
          error?: string;
          steps: Array<{
            phase?: string;
            name: string;
            order?: number;
            man_power?: number;
            std_minutes?: number;
          }>;
        }>;
        okCount: number;
        errorCount: number;
      }>('/api/job-templates/import', { method: 'POST', body: formData });
      const selected: Record<number, boolean> = {};
      for (const row of result.rows) {
        if (row.ok) selected[row.row] = true;
      }
      setModal({
        type: 'template-import-preview',
        rows: result.rows,
        okCount: result.okCount,
        errorCount: result.errorCount,
        selected,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Import template gagal');
    } finally {
      setBusy(false);
    }
  }

  async function commitTemplateImportPreview() {
    if (modal?.type !== 'template-import-preview') return;
    const rows = modal.rows
      .filter((r) => r.ok && modal.selected[r.row])
      .map((r) => ({
        id: r.id || undefined,
        category: r.category,
        name: r.name,
        active: r.active,
        steps: r.steps,
      }));
    if (!rows.length) {
      setError('Pilih minimal satu baris OK untuk diimpor');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await api<{
        imported: number;
        updated: number;
        skipped: string[];
      }>('/api/job-templates/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rows }),
      });
      setTemplateImportMsg(
        `Import OK: ${result.imported} baru, ${result.updated} diupdate` +
          (result.skipped.length
            ? ` · ${result.skipped.length} baris dilewati`
            : '')
      );
      setModal({ type: 'templates' });
      await invalidateTemplates();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Import template gagal');
    } finally {
      setBusy(false);
    }
  }

  async function downloadTemplateUploadExcel() {
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/job-templates/template', {
        credentials: 'include',
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          error?: string;
        } | null;
        throw new Error(body?.error || `Gagal unduh template (${res.status})`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'template-upload-job-template.xlsx';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal unduh template Excel');
    } finally {
      setBusy(false);
    }
  }

  async function downloadTechniciansDataExcel() {
    setBusy(true);
    setError('');
    try {
      const params = new URLSearchParams();
      if (masterTechQuery.trim()) params.set('q', masterTechQuery.trim());
      const qs = params.toString();
      const res = await fetch(
        `/api/technicians/download${qs ? `?${qs}` : ''}`,
        { credentials: 'include' }
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          error?: string;
        } | null;
        throw new Error(body?.error || `Gagal unduh Excel (${res.status})`);
      }
      const blob = await res.blob();
      const disposition = res.headers.get('Content-Disposition') || '';
      const matched = disposition.match(/filename="([^"]+)"/i);
      const filename = matched?.[1] || 'teknisi.xlsx';
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal unduh Excel teknisi');
    } finally {
      setBusy(false);
    }
  }

  async function downloadUsersDataExcel() {
    setBusy(true);
    setError('');
    try {
      const params = new URLSearchParams();
      if (masterUserQuery.trim()) params.set('q', masterUserQuery.trim());
      const qs = params.toString();
      const res = await fetch(`/api/users/download${qs ? `?${qs}` : ''}`, {
        credentials: 'include',
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          error?: string;
        } | null;
        throw new Error(body?.error || `Gagal unduh Excel (${res.status})`);
      }
      const blob = await res.blob();
      const disposition = res.headers.get('Content-Disposition') || '';
      const matched = disposition.match(/filename="([^"]+)"/i);
      const filename = matched?.[1] || 'users.xlsx';
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal unduh Excel user');
    } finally {
      setBusy(false);
    }
  }

  async function importUsersFile(file: File) {
    setBusy(true);
    setError('');
    setUserImportMsg('');
    try {
      const fd = new FormData();
      fd.append('file', file);
      const result = await api<{
        rows: Array<{
          row: number;
          username: string;
          password: string;
          name: string;
          email: string;
          phone: string;
          level: string;
          shift_name: string;
          shift_id: string;
          active: '' | '1' | '0';
          ok: boolean;
          action: 'create' | 'update' | 'skip';
          error?: string;
        }>;
        okCount: number;
        errorCount: number;
      }>('/api/users/import', { method: 'POST', body: fd });
      const selected: Record<number, boolean> = {};
      for (const row of result.rows) {
        if (row.ok) selected[row.row] = true;
      }
      setModal({
        type: 'user-import-preview',
        rows: result.rows.map((r) => ({
          ...r,
          shift_name: r.shift_name || '',
          shift_id: r.shift_id || '',
        })),
        okCount: result.okCount,
        errorCount: result.errorCount,
        selected,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Import user gagal');
    } finally {
      setBusy(false);
    }
  }

  async function commitUserImportPreview() {
    if (modal?.type !== 'user-import-preview') return;
    const rows = modal.rows
      .filter((r) => r.ok && modal.selected[r.row])
      .map((r) => ({
        username: r.username,
        password: r.password || '',
        name: r.name,
        email: r.email,
        phone: r.phone,
        level: r.level,
        shift_id: r.shift_id || '',
        shift_name: r.shift_name || '',
        active: r.active,
        action:
          r.action === 'update' ? ('update' as const) : ('create' as const),
      }));
    if (!rows.length) {
      setError('Pilih minimal satu baris OK untuk diimpor');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await api<{
        imported: number;
        updated: number;
        skipped: string[];
      }>('/api/users/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rows }),
      });
      setUserImportMsg(
        `Import OK: ${result.imported} baru, ${result.updated} diupdate` +
          (result.skipped?.length ? ` · dilewati ${result.skipped.length}` : '')
      );
      await invalidateUsers();
      setModal({ type: 'users' });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Import user gagal');
    } finally {
      setBusy(false);
    }
  }

  async function downloadTemplatesDataExcel(opts?: {
    id?: string;
    category?: '' | JobTemplateCategory;
  }) {
    setBusy(true);
    setError('');
    try {
      const params = new URLSearchParams();
      if (opts?.id) params.set('id', opts.id);
      else if (opts?.category) params.set('category', opts.category);
      const qs = params.toString();
      const res = await fetch(
        `/api/job-templates/download${qs ? `?${qs}` : ''}`,
        { credentials: 'include' }
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          error?: string;
        } | null;
        throw new Error(body?.error || `Gagal unduh Excel (${res.status})`);
      }
      const blob = await res.blob();
      const disposition = res.headers.get('Content-Disposition') || '';
      const matched = disposition.match(/filename="([^"]+)"/i);
      const filename =
        matched?.[1] ||
        (opts?.id
          ? `job-template-${opts.id}.xlsx`
          : opts?.category
          ? `job-templates-${opts.category}.xlsx`
          : 'job-templates.xlsx');
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(
        e instanceof Error ? e.message : 'Gagal unduh Excel data template'
      );
    } finally {
      setBusy(false);
    }
  }

  function openTechCreate() {
    setTechForm({
      user_id: '',
      name: '',
      sn: '',
      badge_id: '',
      email: '',
      phone: '',
      shift_name: '',
      status: 'available',
      superior_user_id: '',
    });
    setModal({ type: 'tech-form', mode: 'create' });
  }

  function openTechEdit(tech: Technician & { shift_name?: string }) {
    setTechForm({
      user_id: tech.user_id || '',
      name: tech.name,
      sn: tech.sn,
      badge_id: tech.badge_id || '',
      email: tech.email || '',
      phone: tech.phone || '',
      shift_name: tech.shift_name || '',
      status: tech.status === 'offline' ? 'offline' : 'available',
      superior_user_id: tech.superior_user_id || '',
    });
    setModal({ type: 'tech-form', mode: 'edit', tech });
  }

  function applyTechnicianUserCandidate(userId: string) {
    const user = technicianUserCandidates.find((u) => u.id === userId);
    if (!user) {
      setError('');
      setTechForm((prev) => ({
        ...prev,
        user_id: '',
        name: '',
        sn: '',
        badge_id: '',
        email: '',
        phone: '',
        shift_name: '',
      }));
      return;
    }
    if (user.already_linked) {
      setError(
        `User "${user.name || user.username}" sudah terdaftar di Master Teknisi`
      );
      setTechForm((prev) => ({
        ...prev,
        user_id: '',
        name: '',
        sn: '',
        badge_id: '',
        email: '',
        phone: '',
        shift_name: '',
      }));
      return;
    }
    setError('');
    const username = String(user.username || '').trim();
    setTechForm((prev) => ({
      ...prev,
      user_id: user.id,
      name: String(user.name || username).trim(),
      sn: username,
      badge_id: username,
      email: String(user.email || '').trim(),
      phone: String(user.phone || '').trim(),
      shift_name: String(user.shift_name || '').trim(),
    }));
  }

  async function invalidateTechnicianLists() {
    await queryClient.invalidateQueries({
      queryKey: ['board', 'technicians'],
    });
    await queryClient.invalidateQueries({
      queryKey: queryKeys.technicianCandidates,
    });
  }

  async function saveTech() {
    if (modal?.type !== 'tech-form') return;
    if (
      !techForm.name.trim() ||
      !techForm.sn.trim() ||
      !techForm.badge_id.trim() ||
      !techForm.email.trim() ||
      !techForm.phone.trim()
    ) {
      return;
    }
    if (modal.mode === 'create' && !techForm.user_id.trim()) {
      setError('Pilih user teknisi dari Master User');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const payload = {
        name: techForm.name,
        sn: techForm.sn,
        badge_id: techForm.badge_id,
        email: techForm.email,
        phone: techForm.phone,
        superior_user_id: techForm.superior_user_id,
        ...(modal.tech?.status === 'busy' ? {} : { status: techForm.status }),
      };
      if (modal.mode === 'create') {
        const loginUsername = techForm.sn.trim();
        await api('/api/technicians', {
          method: 'POST',
          body: JSON.stringify({
            ...payload,
            user_id: techForm.user_id,
          }),
        });
        setMasterTechDraft(loginUsername);
        setMasterTechQuery(loginUsername);
        setMasterTechPage(1);
      } else if (modal.tech) {
        await api(`/api/technicians/${modal.tech.id}`, {
          method: 'PATCH',
          body: JSON.stringify(payload),
        });
      }
      setModal({ type: 'techs' });
      await invalidateDashboard();
      await invalidateTechnicianLists();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal simpan teknisi');
    } finally {
      setBusy(false);
    }
  }

  async function confirmDeleteTech() {
    if (modal?.type !== 'delete-tech') return;
    setBusy(true);
    setError('');
    try {
      await api(`/api/technicians/${modal.tech.id}`, { method: 'DELETE' });
      setModal({ type: 'techs' });
      await invalidateDashboard();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal hapus teknisi');
    } finally {
      setBusy(false);
    }
  }

  async function importTechniciansFile(file: File) {
    setBusy(true);
    setError('');
    setTechImportMsg('');
    try {
      const fd = new FormData();
      fd.append('file', file);
      const result = await api<{
        rows: Array<{
          row: number;
          name: string;
          sn: string;
          badge_id: string;
          email: string;
          phone: string;
          status: '' | 'available' | 'offline';
          shift_name: string;
          shift_id: string;
          ok: boolean;
          action: 'create' | 'update' | 'skip';
          error?: string;
        }>;
        okCount: number;
        errorCount: number;
      }>('/api/technicians/import', { method: 'POST', body: fd });
      const selected: Record<number, boolean> = {};
      for (const row of result.rows) {
        if (row.ok) selected[row.row] = true;
      }
      setModal({
        type: 'tech-import-preview',
        rows: result.rows.map((r) => ({
          ...r,
          shift_name: r.shift_name || '',
          shift_id: r.shift_id || '',
        })),
        okCount: result.okCount,
        errorCount: result.errorCount,
        selected,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Import teknisi gagal');
    } finally {
      setBusy(false);
    }
  }

  async function commitTechnicianImportPreview() {
    if (modal?.type !== 'tech-import-preview') return;
    const rows = modal.rows
      .filter((r) => r.ok && modal.selected[r.row])
      .map((r) => ({
        name: r.name,
        sn: r.sn,
        badge_id: r.badge_id,
        email: r.email,
        phone: r.phone,
        status: r.status,
        shift_id: r.shift_id || '',
        shift_name: r.shift_name || '',
        action:
          r.action === 'update' ? ('update' as const) : ('create' as const),
      }));
    if (!rows.length) {
      setError('Pilih minimal satu baris OK untuk diimpor');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await api<{
        imported: number;
        updated: number;
        skipped: string[];
      }>('/api/technicians/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rows }),
      });
      setTechImportMsg(
        `Import OK: ${result.imported} baru, ${result.updated} diupdate` +
          (result.skipped.length
            ? ` · ${result.skipped.length} baris dilewati`
            : '')
      );
      setModal({ type: 'techs' });
      await invalidateDashboard();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Import teknisi gagal');
    } finally {
      setBusy(false);
    }
  }

  function openUsersMaster() {
    if (userLevel !== 'superuser') {
      setError('Master User hanya untuk superuser');
      return;
    }
    setError('');
    setMasterUserDraft('');
    setMasterUserQuery('');
    setModal({ type: 'users' });
  }

  function openUserCreate() {
    setUserForm({
      username: '',
      password: '',
      name: '',
      email: '',
      phone: '',
      level: 'teknisi',
      shift_id: '',
      active: '1',
    });
    setModal({ type: 'user-form', mode: 'create' });
  }

  function openUserEdit(user: AppUserPublic) {
    setUserForm({
      username: user.username,
      password: '',
      name: user.name,
      email: user.email || '',
      phone: user.phone || '',
      level: user.level,
      shift_id: user.shift_id || '',
      active: user.active,
    });
    setModal({ type: 'user-form', mode: 'edit', user });
  }

  function shiftLabelForUser(shiftId: string | undefined): string {
    const id = String(shiftId || '').trim();
    if (!id) return '';
    const found = masterShifts.find((s) => s.id === id);
    if (!found) return id;
    return found.name || found.code || id;
  }

  function handoverShiftSelectOptionNodes(rawValue: string) {
    const selected = matchHandoverShiftSelectValue(rawValue, masterShifts);
    const hasSelected = handoverShiftSelectOptions.some(
      (o) => o.value === selected
    );
    return (
      <>
        <option value=''>—</option>
        {selected && !hasSelected ? (
          <option value={selected}>{selected}</option>
        ) : null}
        {handoverShiftSelectOptions.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </>
    );
  }

  async function saveUser() {
    if (modal?.type !== 'user-form') return;
    if (!userForm.username.trim()) return;
    if (modal.mode === 'create' && !userForm.password) return;
    setBusy(true);
    setError('');
    try {
      if (modal.mode === 'create') {
        await api('/api/users', {
          method: 'POST',
          body: JSON.stringify({
            username: userForm.username,
            password: userForm.password,
            name: userForm.name,
            email: userForm.email,
            phone: userForm.phone,
            level: userForm.level,
            shift_id: userForm.shift_id,
            active: userForm.active,
          }),
        });
      } else if (modal.user) {
        await api(`/api/users/${modal.user.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            username: userForm.username,
            name: userForm.name,
            email: userForm.email,
            phone: userForm.phone,
            level: userForm.level,
            shift_id: userForm.shift_id,
            active: userForm.active,
            ...(userForm.password ? { password: userForm.password } : {}),
          }),
        });
      }
      await invalidateUsers();
      await invalidateTechnicianLists();
      setModal({ type: 'users' });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal simpan user');
    } finally {
      setBusy(false);
    }
  }

  async function confirmDeleteUser() {
    if (modal?.type !== 'delete-user') return;
    setBusy(true);
    setError('');
    try {
      await api(`/api/users/${modal.user.id}`, { method: 'DELETE' });
      await invalidateUsers();
      await invalidateTechnicianLists();
      setModal({ type: 'users' });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal hapus user');
    } finally {
      setBusy(false);
    }
  }

  function openAttendanceCreate() {
    const today = new Date().toISOString().slice(0, 10);
    setAttendanceForm({
      date: attendanceDateFilter || today,
      technician_id: '',
      technician_name: '',
      pernr: '',
      status: 'hadir',
      dws: '',
      check_in: '',
      check_out: '',
      absence: '',
      note: '',
    });
    setModal({ type: 'attendance-form', mode: 'create' });
  }

  function openAttendanceEdit(row: Attendance) {
    setAttendanceForm({
      date: row.date,
      technician_id: row.technician_id,
      technician_name: row.technician_name,
      pernr: row.pernr,
      status: row.status,
      dws: row.dws,
      check_in: row.check_in,
      check_out: row.check_out,
      absence: row.absence,
      note: row.note,
    });
    setModal({ type: 'attendance-form', mode: 'edit', row });
  }

  async function saveAttendance() {
    if (modal?.type !== 'attendance-form') return;
    if (!attendanceForm.date || !attendanceForm.technician_name.trim()) return;
    setBusy(true);
    setError('');
    try {
      const payload = {
        ...attendanceForm,
        technician_name: attendanceForm.technician_name.trim(),
        pernr: attendanceForm.pernr.trim(),
      };
      if (modal.mode === 'create') {
        await api('/api/attendance', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
      } else if (modal.row) {
        await api(`/api/attendance/${modal.row.id}`, {
          method: 'PATCH',
          body: JSON.stringify(payload),
        });
      }
      setModal({ type: 'attendance' });
      await invalidateDashboard();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal simpan daftar hadir');
    } finally {
      setBusy(false);
    }
  }

  async function confirmDeleteAttendance() {
    if (modal?.type !== 'delete-attendance') return;
    setBusy(true);
    setError('');
    try {
      await api(`/api/attendance/${modal.row.id}`, { method: 'DELETE' });
      setModal({ type: 'attendance' });
      await invalidateDashboard();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal hapus daftar hadir');
    } finally {
      setBusy(false);
    }
  }

  async function importAttendanceFile(file: File) {
    setBusy(true);
    setError('');
    setAttendanceImportMsg('');
    try {
      const fd = new FormData();
      fd.append('file', file);
      fd.append(
        'sync_tech_status',
        attendanceSyncTech && canTechUpdate ? '1' : '0'
      );
      const result = await api<{
        imported: number;
        updated: number;
        unmatched: string[];
        date: string;
        tech_available?: number;
        tech_offline?: number;
      }>('/api/attendance/import', { method: 'POST', body: fd });
      if (result.date) setAttendanceDateFilter(result.date);
      setAttendanceImportMsg(
        `Import OK: ${result.imported} baru, ${result.updated} diupdate` +
          (result.unmatched.length
            ? ` · ${result.unmatched.length} tidak match teknisi`
            : '') +
          (typeof result.tech_offline === 'number'
            ? ` · status: ${result.tech_available ?? 0} available, ${
                result.tech_offline
              } offline`
            : '')
      );
      await invalidateDashboard();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Import gagal');
    } finally {
      setBusy(false);
    }
  }

  async function syncMealsPresence(opts?: { file?: File }) {
    setBusy(true);
    setError('');
    setAttendanceImportMsg('');
    try {
      let result: {
        available: number;
        offline: number;
        busy_skipped: number;
        badge_count: number;
        unmatched_badges: string[];
        attendance_upserted: number;
        date: string;
        sheet_used?: string;
        rule?: string;
      };
      if (opts?.file) {
        const fd = new FormData();
        fd.append('file', opts.file);
        if (attendanceDateFilter) fd.append('date', attendanceDateFilter);
        result = await api('/api/attendance/sync-sharepoint', {
          method: 'POST',
          body: fd,
        });
      } else {
        result = await api('/api/attendance/sync-sharepoint', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            date: attendanceDateFilter || undefined,
          }),
        });
      }
      if (result.date) setAttendanceDateFilter(result.date);
      setAttendanceImportMsg(
        `Meals/presence OK: ${result.available} available, ${result.offline} offline` +
          (result.busy_skipped
            ? ` · ${result.busy_skipped} busy di-skip`
            : '') +
          ` · ${result.badge_count} badge di Excel` +
          (result.unmatched_badges?.length
            ? ` · ${result.unmatched_badges.length} badge belum ada di master`
            : '') +
          (result.sheet_used ? ` · sheet: ${result.sheet_used}` : '')
      );
      await invalidateDashboard();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Sync meals / kehadiran gagal');
    } finally {
      setBusy(false);
    }
  }

  const form = useJobFormStore((s) => s.form);
  const setForm = useJobFormStore((s) => s.setForm);
  const resetForm = useJobFormStore((s) => s.resetForm);
  const loadForm = useJobFormStore((s) => s.loadForm);

  const assignTechIds = useAssignStore((s) => s.techIds);
  const assignDraft = useAssignStore((s) => s.draft);
  const assignQuery = useAssignStore((s) => s.query);
  const openAssignStore = useAssignStore((s) => s.openForJob);
  const setAssignDraft = useAssignStore((s) => s.setDraft);
  const applyAssignSearch = useAssignStore((s) => s.applySearch);
  const clearAssignSearch = useAssignStore((s) => s.clearSearch);
  const toggleAssignTech = useAssignStore((s) => s.toggleTech);
  const clearAssignTechs = useAssignStore((s) => s.clearTechs);
  const resetAssign = useAssignStore((s) => s.reset);

  const techDraft = useTechnicianBoardStore((s) => s.draft);
  const techQuery = useTechnicianBoardStore((s) => s.query);
  const setTechDraft = useTechnicianBoardStore((s) => s.setDraft);
  const applyTechSearch = useTechnicianBoardStore((s) => s.applySearch);
  const clearTechSearch = useTechnicianBoardStore((s) => s.clearSearch);

  const TECH_PAGE_SIZE = 5;
  const [techPage, setTechPage] = useState<Record<TechnicianStatus, number>>({
    available: 1,
    busy: 1,
    offline: 1,
  });
  const techStatusFilter = useDashboardFiltersStore((s) => s.techStatusFilter);
  const setTechStatusFilter = useDashboardFiltersStore(
    (s) => s.setTechStatusFilter
  );
  const jobSectionFilter = useDashboardFiltersStore((s) => s.jobSectionFilter);
  const setJobSectionFilter = useDashboardFiltersStore(
    (s) => s.setJobSectionFilter
  );
  const jobOwnershipMine = useDashboardFiltersStore((s) => s.jobOwnershipMine);
  const jobOwnershipDelegated = useDashboardFiltersStore(
    (s) => s.jobOwnershipDelegated
  );
  const setJobOwnershipMine = useDashboardFiltersStore(
    (s) => s.setJobOwnershipMine
  );
  const setJobOwnershipDelegated = useDashboardFiltersStore(
    (s) => s.setJobOwnershipDelegated
  );
  const jobPriorityFilter = useDashboardFiltersStore(
    (s) => s.jobPriorityFilter
  );
  const setJobPriorityFilter = useDashboardFiltersStore(
    (s) => s.setJobPriorityFilter
  );
  const jobDeepLink = useJobDeepLink();
  const customerShareOpen =
    jobDeepLink.customerView && Boolean(jobDeepLink.jobId);
  const guestMustSignIn =
    !isLoggedIn &&
    !customerShareOpen &&
    jobDeepLink.locationReady &&
    (sessionStatus !== 'loading' || sessionWaitTimedOut);

  useEffect(() => {
    if (!guestMustSignIn) return;
    const path = `${window.location.pathname}${window.location.search}`;
    if (path.startsWith('/sign-in') || path.startsWith('/auth-gagal')) return;
    window.location.replace(
      `/sign-in?callbackUrl=${encodeURIComponent(path || '/')}`
    );
  }, [guestMustSignIn]);

  useEffect(() => {
    if (!jobDeepLink.ready || !jobDeepLink.jobId || !jobDeepLink.section)
      return;
    setJobSectionFilter(jobDeepLink.section);
    setJobOwnershipMine(false);
    setJobOwnershipDelegated(false);
    setJobPriorityFilter('');
  }, [
    jobDeepLink.ready,
    jobDeepLink.jobId,
    jobDeepLink.section,
    setJobSectionFilter,
    setJobOwnershipMine,
    setJobOwnershipDelegated,
    setJobPriorityFilter,
  ]);

  const jobOwnershipFilter = useMemo(
    () =>
      userLevel === 'teknisi'
        ? 'all'
        : resolveJobOwnershipFilter(jobOwnershipMine, jobOwnershipDelegated),
    [userLevel, jobOwnershipMine, jobOwnershipDelegated]
  );

  const JOB_PAGE_SIZE = 5;
  const [activeJobPage, setActiveJobPage] = useState(1);
  const [queueJobPage, setQueueJobPage] = useState(1);
  const [completedJobPage, setCompletedJobPage] = useState(1);
  const [completedJobCursors, setCompletedJobCursors] = useState<
    (string | null)[]
  >([null]);
  const [cancelledJobPage, setCancelledJobPage] = useState(1);
  const [cancelledJobCursors, setCancelledJobCursors] = useState<
    (string | null)[]
  >([null]);

  const MASTER_PAGE_SIZE = 10;
  const [unitMasterPage, setUnitMasterPage] = useState(1);
  const [masterTechPage, setMasterTechPage] = useState(1);
  const [masterUserPage, setMasterUserPage] = useState(1);
  const [attendancePage, setAttendancePage] = useState(1);
  const [attendanceDraft, setAttendanceDraft] = useState('');
  const [attendanceQuery, setAttendanceQuery] = useState('');
  const [attendanceDateFilter, setAttendanceDateFilter] = useState('');
  const [attendanceSyncTech, setAttendanceSyncTech] = useState(true);
  const [attendanceImportMsg, setAttendanceImportMsg] = useState('');
  const [attendanceForm, setAttendanceForm] = useState({
    date: '',
    technician_id: '',
    technician_name: '',
    pernr: '',
    status: 'hadir' as AttendanceStatus,
    dws: '',
    check_in: '',
    check_out: '',
    absence: '',
    note: '',
  });
  const [templatePreview, setTemplatePreview] = useState<JobTemplate | null>(
    null
  );
  /** Selected pending step ids per job — for parallel batch start. */
  const [selectedStepsByJob, setSelectedStepsByJob] = useState<
    Record<string, string[]>
  >({});
  const [stepTechnicianIds, setStepTechnicianIds] = useState<string[]>([]);
  const [stepNoteDraft, setStepNoteDraft] = useState('');
  const [stepNoteEditingId, setStepNoteEditingId] = useState('');
  const [stepPhotoDrafts, setStepPhotoDrafts] = useState<StepPhotoDraft[]>([]);
  const [stepPhotoRemoveIds, setStepPhotoRemoveIds] = useState<string[]>([]);
  const [jobPhotoDrafts, setJobPhotoDrafts] = useState<StepPhotoDraft[]>([]);
  const [jobPhotoRemoveIds, setJobPhotoRemoveIds] = useState<string[]>([]);
  const [stepNotePdfDraft, setStepNotePdfDraft] =
    useState<StepNotePdfDraft | null>(null);
  const [stepNotePdfRemove, setStepNotePdfRemove] = useState(false);
  /** sequential = auto one-by-one; parallel = checkbox batch start. */
  const [stepModeByJob, setStepModeByJob] = useState<
    Record<string, 'sequential' | 'parallel'>
  >({});
  const [handoverDraftByJob, setHandoverDraftByJob] = useState<
    Record<
      string,
      {
        title: string;
        note: string;
        from_name: string;
        from_user_id: string;
        to_name: string;
        to_user_id: string;
      }
    >
  >({});
  /** Mode aksi handover per job: tampilkan UI sesuai pilihan. */
  const [handoverModeByJob, setHandoverModeByJob] = useState<
    Record<string, 'tambah' | 'ubah' | 'hapus'>
  >({});
  /** Saat kosong: form input baru muncul setelah klik + Tambah. */
  const [handoverComposeByJob, setHandoverComposeByJob] = useState<
    Record<string, boolean>
  >({});
  type HandoverLocalRow = {
    key: string;
    id?: string;
    title: string;
    shift_date: string;
    to_name: string;
    to_user_id: string;
    from_name: string;
    from_user_id: string;
    from_shift_name?: string;
    to_shift_name?: string;
    note: string;
    progress_text: string;
    handover_text: string;
    plan_technician_ids: string[];
    next_crew_technician_ids: string[];
    now_crew_technician_ids: string[];
    prev_mp_technician_ids: string[];
    header_shift_code?: string;
    header_next_shift_code?: string;
    header_period?: string;
    done: boolean;
    order: number;
  };

  /** Local handover drafts per job (legacy ubah path / delete reorder). */
  const [handoverLocalByJob, setHandoverLocalByJob] = useState<
    Record<string, HandoverLocalRow[]>
  >({});

  function getHandoverMode(jobId: string): 'tambah' | 'ubah' | 'hapus' {
    return handoverModeByJob[jobId] || 'tambah';
  }

  function setHandoverMode(jobId: string, mode: 'tambah' | 'ubah' | 'hapus') {
    setHandoverModeByJob((prev) => ({ ...prev, [jobId]: mode }));
    setHandoverLocalByJob((prev) => {
      if (!prev[jobId]) return prev;
      const next = { ...prev };
      delete next[jobId];
      return next;
    });
    if (mode !== 'tambah') {
      setHandoverDraftByJob((prev) => {
        if (!prev[jobId]) return prev;
        const next = { ...prev };
        delete next[jobId];
        return next;
      });
    }
  }

  const [partLoanDraftByJob, setPartLoanDraftByJob] = useState<
    Record<string, { part_name: string; note: string; status: PartLoanStatus }>
  >({});
  const [partLoanModeByJob, setPartLoanModeByJob] = useState<
    Record<string, 'tambah' | 'ubah' | 'hapus'>
  >({});
  const [partLoanComposeByJob, setPartLoanComposeByJob] = useState<
    Record<string, boolean>
  >({});
  const [partLoanLocalByJob, setPartLoanLocalByJob] = useState<
    Record<
      string,
      Array<{
        key: string;
        id?: string;
        part_name: string;
        note: string;
        status: PartLoanStatus;
        order: number;
      }>
    >
  >({});
  /** Loading state untuk tambah/simpan/hapus handover & part-loan. */
  const [notePanelBusy, setNotePanelBusy] = useState<{
    jobId: string;
    panel: 'handover' | 'part-loan';
    action: 'add' | 'save' | 'delete';
  } | null>(null);

  function isNotePanelBusy(
    jobId: string,
    panel: 'handover' | 'part-loan',
    action?: 'add' | 'save' | 'delete'
  ) {
    if (!notePanelBusy) return false;
    if (notePanelBusy.jobId !== jobId || notePanelBusy.panel !== panel) {
      return false;
    }
    return action ? notePanelBusy.action === action : true;
  }

  function notePanelBusyLabel(action: 'add' | 'save' | 'delete') {
    if (action === 'add') return 'Menambah...';
    if (action === 'save') return 'Menyimpan...';
    return 'Menghapus...';
  }

  type PartLoanLocalRow = {
    key: string;
    id?: string;
    part_name: string;
    note: string;
    status: PartLoanStatus;
    order: number;
  };

  function getPartLoanMode(jobId: string): 'tambah' | 'ubah' | 'hapus' {
    return partLoanModeByJob[jobId] || 'tambah';
  }

  function setPartLoanMode(jobId: string, mode: 'tambah' | 'ubah' | 'hapus') {
    setPartLoanModeByJob((prev) => ({ ...prev, [jobId]: mode }));
    setPartLoanLocalByJob((prev) => {
      if (!prev[jobId]) return prev;
      const next = { ...prev };
      delete next[jobId];
      return next;
    });
    if (mode !== 'tambah') {
      setPartLoanDraftByJob((prev) => {
        if (!prev[jobId]) return prev;
        const next = { ...prev };
        delete next[jobId];
        return next;
      });
    }
  }

  function getStepMode(jobId: string): 'sequential' | 'parallel' {
    return stepModeByJob[jobId] || 'sequential';
  }

  function setStepMode(jobId: string, mode: 'sequential' | 'parallel') {
    setStepModeByJob((prev) => ({ ...prev, [jobId]: mode }));
    if (mode === 'sequential') {
      setSelectedStepsByJob((prev) => {
        const next = { ...prev };
        delete next[jobId];
        return next;
      });
    }
  }

  const jobDraft = useJobBoardStore((s) => s.draft);
  const jobQuery = useJobBoardStore((s) => s.query);
  const setJobDraft = useJobBoardStore((s) => s.setDraft);
  const applyJobSearch = useJobBoardStore((s) => s.applySearch);
  const clearJobSearch = useJobBoardStore((s) => s.clearSearch);

  function openCreate() {
    if (!canJobCreate) return;
    resetForm();
    setTemplatePreview(null);
    setJobPhotoDrafts([]);
    setJobPhotoRemoveIds([]);
    setModal({ type: 'create' });
  }

  function openEdit(job: JobWithDetails) {
    if (!canManageJob(job)) return;
    setJobPhotoDrafts([]);
    setJobPhotoRemoveIds([]);
    loadForm({
      title: job.title,
      priority: normalizeJobPriority(job.priority),
      unit_id: job.unit_id || '',
      customer_id: job.customer_id || '',
      smu: job.smu != null && Number(job.smu) > 0 ? String(job.smu) : '',
      arrived_at: String(job.arrived_at || '').slice(0, 16),
      promise_at: String(job.promise_at || '').slice(0, 16),
      est_revision_at: String(job.est_revision_at || '').slice(0, 16),
      release_at: String(job.release_at || '').slice(0, 16),
      description: job.description,
      estimated_minutes: String(job.estimated_minutes || 60),
      steps: job.steps.map((s) => s.name).join('\n'),
    });
    setModal({ type: 'edit', job });
  }

  function openAssign(job: JobWithDetails) {
    if (!canAssignForJob(job)) return;
    const existing =
      job.technicians?.map((t) => t.id) ||
      (job.technician_id ? [job.technician_id] : []);
    openAssignStore(job.id, existing);
    setModal({ type: 'assign', job });
  }

  async function openDelegate(job: JobWithDetails) {
    if (!canDelegateForJob(job)) return;
    setError('');
    setDelegateForemanId(job.delegated_to_user_id || '');
    const cached = listCachedForemen(queryClient).filter(
      (u) => u.id !== userId
    );
    const openWith = (list: AppUserPublic[]) => {
      setForemanOptions(list.filter((u) => u.id !== userId));
      setModal({ type: 'delegate-job', job });
    };
    if (!isBrowserOnline()) {
      if (!cached.length) {
        setError(
          'Daftar foreman belum tersimpan. Buka Delegasi sekali saat online.'
        );
        return;
      }
      openWith(cached);
      return;
    }
    setBusy(true);
    try {
      const list = await api<AppUserPublic[]>('/api/users/foremen');
      queryClient.setQueryData(queryKeys.foremen, list);
      openWith(list);
    } catch (e) {
      if (cached.length && isNetworkError(e)) {
        openWith(cached);
        return;
      }
      setError(e instanceof Error ? e.message : 'Gagal memuat daftar foreman');
    } finally {
      setBusy(false);
    }
  }

  function closeModal() {
    resetAssign();
    setHandoverToQuery('');
    setHandoverToPage(1);
    setAssignPickerPage(1);
    setStepPhotoDrafts([]);
    setStepPhotoRemoveIds([]);
    setJobPhotoDrafts([]);
    setJobPhotoRemoveIds([]);
    setStepNoteDraft('');
    setStepNoteEditingId('');
    setStepNotePdfDraft(null);
    setStepNotePdfRemove(false);
    setModal(null);
  }

  function dismissProcessAlert() {
    if (handoverFormFromMaster) {
      setModal({ type: 'handovers' });
      return;
    }
    closeModal();
  }

  function visibleStepPhotos(step: JobWithDetails['steps'][0]) {
    return (step.photos || []).filter(
      (p) => !stepPhotoRemoveIds.includes(p.id)
    );
  }

  function stepHasEvidence(step: JobWithDetails['steps'][0]) {
    return visibleStepPhotos(step).length + stepPhotoDrafts.length > 0;
  }

  function stepHasNoteText(step: JobWithDetails['steps'][0], draft = '') {
    return Boolean(draft.trim() || stepHasNote(step));
  }

  function notesForStepDisplay(step: JobWithDetails['steps'][0], jobId = '') {
    return (
      attachStepNotes({
        ...step,
        job_id: String(step.job_id || jobId || ''),
      }).notes || []
    );
  }

  function renderStepNoteThread(
    step: JobWithDetails['steps'][0],
    opts?: { allowEdit?: boolean; job?: JobWithDetails }
  ) {
    const notes = notesForStepDisplay(step, opts?.job?.id);
    if (!notes.length) {
      return <span className='step-note-body'>—</span>;
    }
    const canEdit = Boolean(
      opts?.allowEdit && opts.job && canNotesDeleteForJob(opts.job)
    );
    return notes.map((n) => {
      const when = formatStepNoteAt(n.created_at);
      const who = String(n.user_name || '').trim();
      const edited = n.edited_at
        ? n.edited_by_name
          ? ` (${t('job.stepNoteEditedBy', { name: n.edited_by_name })})`
          : ` (${t('job.stepNoteEdited')})`
        : '';
      return (
        <span
          className={`step-note-entry${
            stepNoteEditingId === n.id ? ' is-editing' : ''
          }`}
          key={n.id}
        >
          <span className='step-note-entry-head'>
            <span className='step-note-byline'>
              {when ? (
                <>
                  <MetaIcon>📅</MetaIcon>
                  {when}
                </>
              ) : null}
              {when && (who || edited) ? (
                <span className='step-note-byline-sep'>|</span>
              ) : null}
              {who ? (
                <>
                  <MetaIcon>👷</MetaIcon>
                  <span className='step-note-byline-name'>
                    {who}
                    {edited}
                  </span>
                </>
              ) : (
                edited.trim()
              )}
              {!when && !who && !edited ? t('job.stepNote') : null}
            </span>
            {canEdit ? (
              <button
                type='button'
                className='step-note-edit-btn'
                disabled={busy}
                onClick={() => {
                  setStepNoteEditingId(n.id);
                  setStepNoteDraft(n.body);
                  setStepNotePdfDraft(null);
                  setStepNotePdfRemove(false);
                }}
              >
                {t('job.stepNoteChange')}
              </button>
            ) : null}
          </span>
          <span className='step-note-body'>{n.body}</span>
          {n.file_url || n.file_original_name ? (
            n.file_url ? (
              <a
                className='step-note-pdf-link'
                href={n.file_url}
                target='_blank'
                rel='noreferrer'
                onClick={(e) => e.stopPropagation()}
              >
                {n.file_original_name || 'lampiran.pdf'}
              </a>
            ) : (
              <span className='step-note-pdf-link'>
                {n.file_original_name || 'lampiran.pdf'}
              </span>
            )
          ) : null}
        </span>
      );
    });
  }

  function stepPhotoActionPayload() {
    return {
      photos: stepPhotoDrafts.map((d) => ({
        photo_base64: d.base64,
        thumb_base64: d.thumb_base64,
        photo_mime: d.mime,
        photo_name: d.name,
      })),
      remove_photo_ids: stepPhotoRemoveIds,
    };
  }

  function jobPhotoActionPayload() {
    return {
      photos: jobPhotoDrafts.map((d) => ({
        photo_base64: d.base64,
        thumb_base64: d.thumb_base64,
        photo_mime: d.mime,
        photo_name: d.name,
      })),
      remove_photo_ids: jobPhotoRemoveIds,
    };
  }

  function visibleJobPhotos(job?: JobWithDetails | null) {
    return (job?.photos || []).filter((p) => !jobPhotoRemoveIds.includes(p.id));
  }

  function currentHandoverFrom() {
    return {
      from_name: (session?.user?.name || displayName || '').trim(),
      from_user_id: userId,
    };
  }

  function emptyHandoverDraft() {
    return {
      title: '',
      note: '',
      to_name: '',
      to_user_id: '',
      ...currentHandoverFrom(),
    };
  }

  async function openHandoverToPicker(
    job: JobWithDetails,
    target: 'draft' | { key: string },
    current: string,
    currentUserId = ''
  ) {
    setError('');
    setHandoverToQuery('');
    setHandoverToPage(1);
    setHandoverToLoading(true);
    setModal({
      type: 'handover-to',
      job,
      target,
      current,
      currentUserId,
    });
    try {
      const list = await api<AppUserPublic[]>('/api/users/handover-recipients');
      const assignedUserIds = new Set(
        (job.technicians || [])
          .map((t) => String(t.user_id || '').trim())
          .filter(Boolean)
      );
      const rank = (u: AppUserPublic) => {
        if (u.level === 'teknisi' && assignedUserIds.has(u.id)) return 0;
        if (u.level === 'teknisi') return 1;
        return 2;
      };
      setHandoverRecipientOptions(
        [...list].sort((a, b) => {
          const byRank = rank(a) - rank(b);
          if (byRank !== 0) return byRank;
          return userDisplayName(a).localeCompare(userDisplayName(b), 'id');
        })
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal memuat daftar penerima');
      setHandoverRecipientOptions([]);
    } finally {
      setHandoverToLoading(false);
    }
  }

  function applyHandoverTo(user: AppUserPublic | null) {
    if (modal?.type !== 'handover-to') return;
    const { job, target } = modal;
    const nextName = user ? userDisplayName(user) : '';
    const nextId = user ? user.id : '';
    if (target === 'draft') {
      if (handoverFormEditor?.jobId === job.id) {
        patchHandoverFormDraft({
          to_name: nextName,
          to_user_id: nextId,
          header_next_shift_code:
            shiftShortCode(handoverShiftLabelByUserId[nextId] || '') ||
            handoverFormEditor?.draft.header_next_shift_code ||
            '',
        });
        reopenHandoverFormModal(job);
        return;
      }
      setHandoverDraftByJob((prev) => ({
        ...prev,
        [job.id]: {
          ...getHandoverDraft(job),
          to_name: nextName,
          to_user_id: nextId,
        },
      }));
      closeModal();
      return;
    }
    setHandoverLocal(job, (rows) =>
      rows.map((r) =>
        r.key === target.key
          ? { ...r, to_name: nextName, to_user_id: nextId }
          : r
      )
    );
    closeModal();
  }

  function renderHandoverFromField(value: string) {
    return (
      <input
        className='handover-input'
        value={value}
        disabled
        readOnly
        tabIndex={-1}
        aria-label={t('job.handoverFrom')}
        placeholder={t('job.handoverFromPlaceholder')}
      />
    );
  }

  function renderHandoverToTrigger(
    job: JobWithDetails,
    value: string,
    target: 'draft' | { key: string },
    userId = ''
  ) {
    return (
      <button
        type='button'
        className='handover-to-trigger'
        disabled={busy}
        onClick={() => void openHandoverToPicker(job, target, value, userId)}
        aria-haspopup='dialog'
        aria-label={t('job.handoverTo')}
      >
        <span
          className={`handover-to-trigger-label${
            value ? '' : ' is-placeholder'
          }`}
        >
          {value || t('job.handoverToPlaceholder')}
        </span>
        <span className='handover-to-caret' aria-hidden>
          ▾
        </span>
      </button>
    );
  }

  function parseSteps(text: string): string[] {
    return text
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  const canEditJobSteps =
    modal?.type === 'create' ||
    (modal?.type === 'edit' &&
      ['queued', 'assigned'].includes(modal.job.status));

  const isTemplateCreate = modal?.type === 'create' && form.mode === 'template';

  const jobFormValid =
    form.title.trim().length > 0 &&
    form.unit_id.trim().length > 0 &&
    form.customer_id.trim().length > 0 &&
    form.arrived_at.trim().length > 0 &&
    form.description.trim().length > 0 &&
    Number(form.estimated_minutes) > 0 &&
    (isTemplateCreate
      ? Boolean(form.template_id)
      : !canEditJobSteps || parseSteps(form.steps).length > 0);

  async function applyJobTemplate(templateId: string) {
    if (!templateId) {
      setTemplatePreview(null);
      setForm({
        template_id: '',
        steps: '',
        estimated_minutes: '90',
      });
      return;
    }
    try {
      const tpl = await fetchTemplate(templateId);
      setTemplatePreview(tpl);
      const stepLines = tpl.steps
        .slice()
        .sort((a, b) => a.order - b.order)
        .map((s) => (s.phase ? `${s.phase}: ${s.name}` : s.name));
      setForm({
        template_id: tpl.id,
        title: `Recondition ${tpl.name}`,
        estimated_minutes: String(tpl.std_minutes || 60),
        steps: stepLines.join('\n'),
        description: `Job recondition ${tpl.name} (time frame standar).`,
      });
    } catch (e) {
      setTemplatePreview(null);
      setError(e instanceof Error ? e.message : 'Gagal load detail template');
    }
  }

  function formatStdLabel(minutes: number): string {
    const m = Math.max(0, Math.round(Number(minutes) || 0));
    const h = Math.floor(m / 60);
    const rem = m % 60;
    const hours = t('common.hours');
    const mins = t('common.minutes');
    if (rem === 0) return `${h} ${hours}`;
    if (h <= 0) return `${rem} ${mins}`;
    return `${h} ${hours} ${rem} ${mins}`;
  }

  function openExportJobsModal() {
    if (!isLoggedIn) {
      setError('Silakan login untuk export laporan job');
      return;
    }
    setExportForm({
      scope: 'active',
      dateField: 'created',
      dateFrom: '',
      dateTo: '',
    });
    setModal({ type: 'export-jobs' });
  }

  function openJobBackupsModal() {
    if (userLevel !== 'superuser') {
      setError('Backup / Undo hanya untuk superuser');
      return;
    }
    setModal({ type: 'backups' });
  }

  function requestExportJobsReport() {
    if (!isLoggedIn) {
      setError('Silakan login untuk export laporan job');
      return;
    }
    if (
      exportForm.dateFrom &&
      exportForm.dateTo &&
      exportForm.dateFrom > exportForm.dateTo
    ) {
      setError('Tanggal dari tidak boleh lebih besar dari tanggal sampai');
      return;
    }
    setError('');
    setModal({ type: 'export-jobs-confirm' });
  }

  async function exportJobsReport() {
    const scope = exportForm.scope;
    const title =
      scope === 'active' ? t('export.busyLabel') : t('export.busyLabelQueue');
    setModal({
      type: 'process-alert',
      title,
      message:
        scope === 'active'
          ? 'Sedang mengekspor job aktif ke Excel...'
          : 'Sedang mengekspor job antrian ke Excel...',
      phase: 'loading',
    });
    setBusy(true);
    setError('');
    try {
      const params = new URLSearchParams({
        scope,
        dateField: exportForm.dateField,
      });
      if (exportForm.dateFrom) params.set('from', exportForm.dateFrom);
      if (exportForm.dateTo) params.set('to', exportForm.dateTo);

      const res = await fetch(`/api/reports/jobs?${params.toString()}`, {
        credentials: 'include',
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          error?: string;
        } | null;
        throw new Error(body?.error || `Gagal export (${res.status})`);
      }
      const blob = await res.blob();
      const disposition = res.headers.get('Content-Disposition') || '';
      const matched = disposition.match(/filename="([^"]+)"/i);
      const filename =
        matched?.[1] ||
        (scope === 'active'
          ? 'report-job-aktif.xlsx'
          : 'report-job-antrian.xlsx');
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setModal({
        type: 'process-alert',
        title,
        message: `Export berhasil.\nFile: ${filename}`,
        phase: 'success',
      });
    } catch (e) {
      const message =
        e instanceof Error ? e.message : 'Gagal export laporan job';
      setError(message);
      setModal({
        type: 'process-alert',
        title,
        message,
        phase: 'error',
      });
    } finally {
      setBusy(false);
    }
  }

  function openHandoversMaster() {
    if (!isLoggedIn) {
      setError(t('nav.exportNeedLogin'));
      return;
    }
    setHandoverFormFromMaster(false);
    setHandoversMasterQDraft(handoversMasterQ);
    setHandoversMasterPage(1);
    if (!handoverFormDate) {
      setHandoverFormDate(new Date().toISOString().slice(0, 10));
    }
    setModal({ type: 'handovers' });
  }

  async function loadHandoverFormHeaderDefaults(
    date: string,
    jobIds?: string[]
  ) {
    const ymd = String(date || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return;
    setHandoverFormHeaderLoading(true);
    try {
      const params = new URLSearchParams({
        date: ymd,
        format: 'json',
      });
      const scopedJobIds = (jobIds ?? handoverFormExportJobIds)
        .map((id) => String(id || '').trim())
        .filter(Boolean);
      if (scopedJobIds.length) params.set('job_ids', scopedJobIds.join(','));
      const res = await fetch(
        `/api/reports/handover-form?${params.toString()}`,
        { credentials: 'include' }
      );
      if (!res.ok) return;
      const payload = (await res.json()) as {
        current_shift_label?: string;
        next_shift_label?: string;
        shift_period?: string;
      };
      setHandoverFormShiftCode(
        shiftShortCode(String(payload.current_shift_label || '')) ||
          String(payload.current_shift_label || '').trim()
      );
      setHandoverFormNextShiftCode(
        shiftShortCode(String(payload.next_shift_label || '')) ||
          String(payload.next_shift_label || '').trim()
      );
      setHandoverFormPeriod(resolvePeriodLabel(payload));
    } catch {
      /* keep manual values */
    } finally {
      setHandoverFormHeaderLoading(false);
    }
  }

  function openHandoverFormExport(opts?: {
    fromMaster?: boolean;
    job?: JobWithDetails;
    jobIds?: string[];
  }) {
    if (!isLoggedIn) {
      setError(t('nav.exportNeedLogin'));
      return;
    }
    setHandoverFormFromMaster(Boolean(opts?.fromMaster));
    const jobIds = opts?.fromMaster
      ? [...(opts.jobIds || handoversMasterSelectedIds)]
      : opts?.job?.id
        ? [String(opts.job.id)]
        : [];
    if (opts?.fromMaster && jobIds.length === 0) {
      setError(t('master.handoverExportNeedSelect'));
      return;
    }
    setHandoverFormExportJobIds(jobIds);
    const ymd = handoverFormDate || new Date().toISOString().slice(0, 10);
    if (!handoverFormDate) {
      setHandoverFormDate(ymd);
    }
    setModal({ type: 'handover-form-export' });
    void loadHandoverFormHeaderDefaults(ymd, jobIds);
  }

  function returnFromHandoverForm() {
    setHandoverFormEditor(null);
    if (handoverFormFromMaster) {
      setHandoverFormFromMaster(false);
      setModal({ type: 'handovers' });
      return;
    }
    closeModal();
  }

  function handoverCandidateSteps(
    job: JobWithDetails,
    field: 'progress' | 'handover'
  ) {
    const statuses =
      field === 'progress'
        ? new Set(['done', 'in_progress'])
        : new Set(['in_progress', 'pending']);
    return (job.steps || [])
      .filter((s) => statuses.has(s.status))
      .sort((a, b) => a.order - b.order);
  }

  function stepNamesAlreadyInHandoverText(text: string) {
    return new Set(
      String(text || '')
        .split(/\r?\n/)
        .map((l) => l.trim().replace(/^[•\-]\s*/, ''))
        .filter(Boolean)
    );
  }

  function patchHandoverFormDraft(patch: Partial<HandoverFormDraft>) {
    setHandoverFormEditor((prev) =>
      prev ? { ...prev, draft: { ...prev.draft, ...patch } } : prev
    );
  }

  function reopenHandoverFormModal(job: JobWithDetails) {
    setModal({ type: 'handover-form', job });
  }

  function resetPlanMpPicker() {
    setPlanMpDraft('');
    setPlanMpQuery('');
    setPlanMpPage(1);
  }

  function resetNextCrewPicker() {
    setNextCrewDraft('');
    setNextCrewQuery('');
    setNextCrewPage(1);
  }

  function resetNowCrewPicker() {
    setNowCrewDraft('');
    setNowCrewQuery('');
    setNowCrewPage(1);
  }

  function resetPrevMpPicker() {
    setPrevMpDraft('');
    setPrevMpQuery('');
    setPrevMpPage(1);
  }

  function crewIdsUnderForeman(
    job: JobWithDetails,
    techs: { id: string; superior_user_id?: string }[]
  ): string[] {
    const foreman =
      String(job.delegated_to_user_id || '').trim() ||
      String(job.assigned_by_user_id || '').trim();
    if (!foreman) return [];
    return techs
      .filter((t) => String(t.superior_user_id || '').trim() === foreman)
      .map((t) => t.id);
  }

  function assigneeIdsFromJob(job: JobWithDetails): string[] {
    if (job.technicians?.length) {
      return job.technicians.map((t) => t.id).filter(Boolean);
    }
    if (job.technician?.id) return [job.technician.id];
    return [];
  }

  function openPlanMpPicker(job: JobWithDetails) {
    resetPlanMpPicker();
    setPlanMpStagingIds([
      ...(handoverFormEditor?.draft.plan_technician_ids || []),
    ]);
    setModal({ type: 'handover-plan-mp', job });
  }

  function applyPlanMpPicker(job: JobWithDetails) {
    patchHandoverFormDraft({ plan_technician_ids: [...planMpStagingIds] });
    setPlanMpStagingIds([]);
    reopenHandoverFormModal(job);
  }

  function cancelPlanMpPicker(job: JobWithDetails) {
    setPlanMpStagingIds([]);
    reopenHandoverFormModal(job);
  }

  function openNextCrewPicker(job: JobWithDetails) {
    resetNextCrewPicker();
    setNextCrewStagingIds([
      ...(handoverFormEditor?.draft.next_crew_technician_ids || []),
    ]);
    setModal({ type: 'handover-next-crew', job });
  }

  function applyNextCrewPicker(job: JobWithDetails) {
    const nextIds = [...nextCrewStagingIds];
    const planIds = (
      handoverFormEditor?.draft.plan_technician_ids || []
    ).filter((id) => nextIds.includes(id));
    patchHandoverFormDraft({
      next_crew_technician_ids: nextIds,
      plan_technician_ids: planIds,
    });
    setNextCrewStagingIds([]);
    reopenHandoverFormModal(job);
  }

  function cancelNextCrewPicker(job: JobWithDetails) {
    setNextCrewStagingIds([]);
    reopenHandoverFormModal(job);
  }

  function openNowCrewPicker(job: JobWithDetails) {
    resetNowCrewPicker();
    setNowCrewStagingIds([
      ...(handoverFormEditor?.draft.now_crew_technician_ids || []),
    ]);
    setModal({ type: 'handover-now-crew', job });
  }

  function applyNowCrewPicker(job: JobWithDetails) {
    patchHandoverFormDraft({
      now_crew_technician_ids: [...nowCrewStagingIds],
    });
    setNowCrewStagingIds([]);
    reopenHandoverFormModal(job);
  }

  function cancelNowCrewPicker(job: JobWithDetails) {
    setNowCrewStagingIds([]);
    reopenHandoverFormModal(job);
  }

  function openPrevMpPicker(job: JobWithDetails) {
    resetPrevMpPicker();
    setPrevMpStagingIds([
      ...(handoverFormEditor?.draft.prev_mp_technician_ids || []),
    ]);
    setModal({ type: 'handover-prev-mp', job });
  }

  function applyPrevMpPicker(job: JobWithDetails) {
    patchHandoverFormDraft({
      prev_mp_technician_ids: [...prevMpStagingIds],
    });
    setPrevMpStagingIds([]);
    reopenHandoverFormModal(job);
  }

  function cancelPrevMpPicker(job: JobWithDetails) {
    setPrevMpStagingIds([]);
    reopenHandoverFormModal(job);
  }

  function openHandoverFormCreate(
    job: JobWithDetails,
    opts?: { fromMaster?: boolean; shiftDate?: string }
  ) {
    const from = currentHandoverFrom();
    resetPlanMpPicker();
    resetNextCrewPicker();
    resetNowCrewPicker();
    resetPrevMpPicker();
    setHandoverFormFromMaster(Boolean(opts?.fromMaster));
    const foremanCrew = crewIdsUnderForeman(job, data?.technicians || []);
    setHandoverFormEditor({
      jobId: job.id,
      mode: 'create',
      draft: {
        title: '',
        shift_date: toDatetimeLocalValue(
          opts?.shiftDate || handoverFormDate || nowDatetimeLocal()
        ),
        from_name: from.from_name,
        from_user_id: from.from_user_id,
        to_name: '',
        to_user_id: '',
        note: '',
        progress_text: '',
        handover_text: '',
        plan_technician_ids: [],
        next_crew_technician_ids: foremanCrew,
        now_crew_technician_ids: foremanCrew,
        prev_mp_technician_ids: assigneeIdsFromJob(job),
        header_shift_code: shiftShortCode(
          handoverShiftLabelByUserId[from.from_user_id] || ''
        ),
        header_next_shift_code: '',
        header_period: '',
        done: false,
      },
    });
    setModal({ type: 'handover-form', job });
  }

  function openHandoverFormEdit(
    job: JobWithDetails,
    row: HandoverLocalRow,
    opts?: { fromMaster?: boolean }
  ) {
    const server = (job.handovers || []).find((h) => h.id === row.id);
    resetPlanMpPicker();
    resetNextCrewPicker();
    resetNowCrewPicker();
    resetPrevMpPicker();
    setHandoverFormFromMaster(Boolean(opts?.fromMaster));
    const foremanCrew = crewIdsUnderForeman(job, data?.technicians || []);
    const savedNext = server?.next_crew_technician_ids || [];
    const savedNow = server?.now_crew_technician_ids || [];
    const savedPrev = server?.prev_mp_technician_ids || [];
    const fromShift =
      server?.from_shift_name ||
      handoverShiftLabelByUserId[row.from_user_id] ||
      '';
    const toShift =
      server?.to_shift_name || handoverShiftLabelByUserId[row.to_user_id] || '';
    setHandoverFormEditor({
      jobId: job.id,
      mode: 'edit',
      handoverId: row.id,
      draft: {
        title: row.title || '',
        shift_date: toDatetimeLocalValue(
          server?.shift_date || handoverFormDate || nowDatetimeLocal()
        ),
        from_name: row.from_name || '',
        from_user_id: row.from_user_id || '',
        to_name: row.to_name || '',
        to_user_id: row.to_user_id || '',
        note: row.note || '',
        progress_text: server?.progress_text || '',
        handover_text: server?.handover_text || '',
        plan_technician_ids: server?.plan_technician_ids || [],
        next_crew_technician_ids: savedNext.length ? savedNext : foremanCrew,
        now_crew_technician_ids: savedNow.length ? savedNow : foremanCrew,
        prev_mp_technician_ids: savedPrev.length
          ? savedPrev
          : assigneeIdsFromJob(job),
        header_shift_code:
          String(server?.header_shift_code || '').trim() ||
          shiftShortCode(fromShift),
        header_next_shift_code:
          String(server?.header_next_shift_code || '').trim() ||
          shiftShortCode(toShift),
        header_period: String(server?.header_period || '').trim(),
        done: row.done,
      },
    });
    setModal({ type: 'handover-form', job });
  }

  function closeHandoverFormEditor() {
    returnFromHandoverForm();
  }

  function openHandoverPickStepsModal(
    job: JobWithDetails,
    field: 'progress' | 'handover'
  ) {
    const draft = handoverFormEditor?.draft;
    if (!draft) return;
    const textKey = field === 'progress' ? 'progress_text' : 'handover_text';
    const already = stepNamesAlreadyInHandoverText(draft[textKey]);
    const candidates = handoverCandidateSteps(job, field);
    const selectedIds = candidates
      .filter((s) => already.has(s.name.trim()))
      .map((s) => s.id);
    setModal({
      type: 'handover-pick-steps',
      job,
      field,
      selectedIds,
    });
  }

  function appendStepsToHandoverFormField(
    field: 'progress_text' | 'handover_text',
    stepNames: string[]
  ) {
    setHandoverFormEditor((prev) => {
      if (!prev) return prev;
      const current = String(prev.draft[field] || '');
      const existing = stepNamesAlreadyInHandoverText(current);
      const toAdd = stepNames
        .map((n) => n.trim())
        .filter((n) => n && !existing.has(n));
      if (!toAdd.length) return prev;
      const block = toAdd.map((n) => `• ${n}`).join('\n');
      const next = current.trim() ? `${current.trim()}\n${block}` : block;
      return { ...prev, draft: { ...prev.draft, [field]: next } };
    });
  }

  async function saveHandoverFormEditor(job: JobWithDetails) {
    const editor = handoverFormEditor;
    if (!editor || editor.jobId !== job.id) return;
    const draft = editor.draft;
    const shiftDate = normalizeShiftDateTime(draft.shift_date);
    if (!shiftDate) {
      setError('Tanggal & waktu shift wajib diisi');
      return;
    }
    if (!draft.progress_text.trim()) {
      setError('Progress wajib diisi');
      return;
    }
    if (!draft.handover_text.trim()) {
      setError('Hand Over wajib diisi');
      return;
    }
    setBusy(true);
    setNotePanelBusy({
      jobId: job.id,
      panel: 'handover',
      action: editor.mode === 'create' ? 'add' : 'save',
    });
    setError('');
    try {
      const fromUserId = draft.from_user_id.trim();
      const toUserId = draft.to_user_id.trim();
      const body = {
        title: draft.title.trim(),
        shift_date: shiftDate,
        from_name: draft.from_name.trim(),
        from_user_id: fromUserId,
        from_shift_name: fromUserId
          ? handoverShiftLabelByUserId[fromUserId] || ''
          : '',
        to_name: draft.to_name.trim(),
        to_user_id: toUserId,
        to_shift_name: toUserId
          ? handoverShiftLabelByUserId[toUserId] || ''
          : '',
        note: draft.note.trim(),
        progress_text: draft.progress_text,
        handover_text: draft.handover_text,
        plan_technician_ids: draft.plan_technician_ids,
        next_crew_technician_ids: draft.next_crew_technician_ids,
        now_crew_technician_ids: draft.now_crew_technician_ids,
        prev_mp_technician_ids: draft.prev_mp_technician_ids,
        header_shift_code: draft.header_shift_code,
        header_next_shift_code: draft.header_next_shift_code,
        header_period: draft.header_period,
        done: draft.done,
      };
      if (editor.mode === 'create') {
        await api(`/api/jobs/${job.id}/handovers`, {
          method: 'POST',
          body: JSON.stringify(body),
        });
      } else if (editor.handoverId) {
        await api(`/api/jobs/${job.id}/handovers/${editor.handoverId}`, {
          method: 'PATCH',
          body: JSON.stringify(body),
        });
      }
      setHandoverComposeByJob((prev) => {
        const next = { ...prev };
        delete next[job.id];
        return next;
      });
      setHandoverLocalByJob((prev) => {
        const next = { ...prev };
        delete next[job.id];
        return next;
      });
      returnFromHandoverForm();
      await invalidateDashboard();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal simpan handover');
    } finally {
      setBusy(false);
      setNotePanelBusy(null);
    }
  }

  async function exportHandoverForm(format: 'pdf' | 'xlsx') {
    const title = t('handoverForm.title');
    setModal({
      type: 'process-alert',
      title,
      message:
        format === 'pdf'
          ? 'Sedang mengekspor Hand Over Form ke PDF...'
          : 'Sedang mengekspor Hand Over Form ke Excel...',
      phase: 'loading',
    });
    setBusy(true);
    setError('');
    try {
      const params = new URLSearchParams({
        date: handoverFormDate,
        format,
      });
      if (handoverFormShiftCode.trim()) {
        params.set('current_shift', handoverFormShiftCode.trim());
      }
      if (handoverFormNextShiftCode.trim()) {
        params.set('next_shift', handoverFormNextShiftCode.trim());
      }
      if (handoverFormPeriod.trim()) {
        params.set('shift_period', handoverFormPeriod.trim());
      }
      if (handoverFormExportJobIds.length) {
        params.set('job_ids', handoverFormExportJobIds.join(','));
      }
      const res = await fetch(
        `/api/reports/handover-form?${params.toString()}`,
        { credentials: 'include' }
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          error?: string;
        } | null;
        throw new Error(body?.error || `Gagal export (${res.status})`);
      }
      const blob = await res.blob();
      const disposition = res.headers.get('Content-Disposition') || '';
      const matched = disposition.match(/filename="([^"]+)"/i);
      const filename =
        matched?.[1] ||
        (format === 'pdf'
          ? `handover-form-${handoverFormDate}.pdf`
          : `handover-form-${handoverFormDate}.xlsx`);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setModal({
        type: 'process-alert',
        title,
        message: `Export berhasil.\nFile: ${filename}`,
        phase: 'success',
      });
    } catch (e) {
      const message =
        e instanceof Error ? e.message : 'Gagal export Hand Over Form';
      setError(message);
      setModal({
        type: 'process-alert',
        title,
        message,
        phase: 'error',
      });
    } finally {
      setBusy(false);
    }
  }

  async function printJobPdf(job: JobWithDetails) {
    setModal({
      type: 'process-alert',
      title: 'Print PDF',
      message: `Sedang menyiapkan PDF untuk:\n${job.title}`,
      phase: 'loading',
    });
    setBusy(true);
    setError('');
    try {
      await new Promise((r) => setTimeout(r, 80));
      await downloadJobPdf(job);
      setModal({
        type: 'process-alert',
        title: 'Print PDF',
        message: `PDF berhasil dibuat untuk:\n${job.title}`,
        phase: 'success',
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Gagal membuat PDF job';
      setError(message);
      setModal({
        type: 'process-alert',
        title: 'Print PDF',
        message,
        phase: 'error',
      });
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    const current =
      (document.documentElement.getAttribute('data-theme') as
        | 'light'
        | 'dark') || 'dark';
    setTheme(current);
    setHideTechPanel(readBoolFlag(HIDE_TECH_PANEL_KEY));
    setHideJobPanel(readBoolFlag(HIDE_JOB_PANEL_KEY));
  }, []);

  function toggleHideTechPanel() {
    setHideTechPanel((prev) => {
      const next = !prev;
      writeBoolFlag(HIDE_TECH_PANEL_KEY, next);
      return next;
    });
  }

  function toggleHideJobPanel() {
    setHideJobPanel((prev) => {
      const next = !prev;
      writeBoolFlag(HIDE_JOB_PANEL_KEY, next);
      return next;
    });
  }

  function toggleTheme() {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    document.documentElement.setAttribute('data-theme', next);
    try {
      localStorage.setItem('tus-theme', next);
    } catch {
      /* ignore */
    }
  }

  function handleAuthClick() {
    if (!isLoggedIn) {
      const next = `${window.location.pathname}${window.location.search}`;
      window.location.href = `/sign-in?callbackUrl=${encodeURIComponent(next)}`;
      return;
    }
    openLogoutConfirm();
  }

  function openLogoutConfirm() {
    setError('');
    setModal({ type: 'logout' });
  }

  function openChangePassword() {
    setError('');
    setPasswordChangeMsg('');
    setPasswordForm({
      currentPassword: '',
      newPassword: '',
      confirmPassword: '',
    });
    setModal({ type: 'change-password' });
  }

  async function openEditProfile() {
    setError('');
    setProfileChangeMsg('');
    setProfileForm({ name: '', email: '', phone: '' });
    setProfilePhotoUrl('');
    setProfilePhotoDraft(null);
    setProfilePhotoRemoved(false);
    setModal({ type: 'edit-profile' });
    setBusy(true);
    try {
      const me = await api<AppUserPublic>('/api/account/profile');
      setProfileForm({
        name: me.name || '',
        email: me.email || '',
        phone: me.phone || '',
      });
      setProfilePhotoUrl(me.photo_url || '');
    } catch (e) {
      setError(e instanceof Error ? e.message : t('profile.loadError'));
    } finally {
      setBusy(false);
    }
  }

  async function saveOwnProfile() {
    if (modal?.type !== 'edit-profile') return;
    setBusy(true);
    setError('');
    setProfileChangeMsg('');
    try {
      const saved = await api<AppUserPublic>('/api/account/profile', {
        method: 'PATCH',
        body: JSON.stringify({
          ...profileForm,
          photo_base64: profilePhotoDraft?.base64,
          photo_mime: profilePhotoDraft?.mime,
          remove_photo: profilePhotoRemoved && !profilePhotoDraft,
        }),
      });
      setProfileForm({
        name: saved.name || '',
        email: saved.email || '',
        phone: saved.phone || '',
      });
      setProfilePhotoUrl(saved.photo_url || '');
      setProfilePhotoDraft(null);
      setProfilePhotoRemoved(false);
      setAvatarUrl(saved.photo_url || '');
      await updateSession({ name: saved.name || saved.username });
      setProfileChangeMsg(t('profile.success'));
    } catch (e) {
      setError(e instanceof Error ? e.message : t('profile.saveError'));
    } finally {
      setBusy(false);
    }
  }

  async function onPickProfilePhoto(file: File | undefined) {
    if (!file) return;
    setError('');
    setBusy(true);
    try {
      const draft = await compressAvatarFile(file);
      setProfilePhotoDraft(draft);
      setProfilePhotoRemoved(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : t('profile.saveError'));
    } finally {
      setBusy(false);
      if (profilePhotoInputRef.current) profilePhotoInputRef.current.value = '';
    }
  }

  async function saveOwnPassword() {
    if (modal?.type !== 'change-password') return;
    setBusy(true);
    setError('');
    setPasswordChangeMsg('');
    try {
      await api<{ ok: true }>('/api/account/password', {
        method: 'POST',
        body: JSON.stringify(passwordForm),
      });
      setPasswordForm({
        currentPassword: '',
        newPassword: '',
        confirmPassword: '',
      });
      setPasswordChangeMsg('Password berhasil diperbarui.');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal mengubah password');
    } finally {
      setBusy(false);
    }
  }

  async function handleLogout() {
    setLoggingOut(true);
    setBusy(true);
    writeCachedSession(null);
    try {
      await signOut({ callbackUrl: '/sign-in' });
    } catch {
      window.location.href = '/sign-in';
    } finally {
      // Keep overlay if redirect is slow; reset if still on page
      setBusy(false);
      setLoggingOut(false);
    }
  }

  const assignPoolQuery = useAssignTechnicianPool(
    assignQuery,
    isLoggedIn &&
      (canJobAssign ||
        modal?.type === 'assign' ||
        modal?.type === 'confirm-assign')
  );
  const planMpPoolQuery = useAssignTechnicianPool(
    planMpQuery,
    isLoggedIn &&
      (modal?.type === 'handover-plan-mp' || handoverFormEditor != null)
  );
  const nextCrewPoolQuery = useTechniciansList({
    status: 'all',
    page: 1,
    limit: 500,
    q: nextCrewQuery || nowCrewQuery || prevMpQuery,
    enabled:
      isLoggedIn &&
      (modal?.type === 'handover-next-crew' ||
        modal?.type === 'handover-now-crew' ||
        modal?.type === 'handover-prev-mp' ||
        handoverFormEditor != null),
  });
  const availableTechs = useMemo(
    () => assignPoolQuery.data?.items || [],
    [assignPoolQuery.data]
  );

  const assignTechLookup = useMemo(() => {
    const map = new Map<string, Technician>();
    for (const t of assignPoolQuery.data?.items || []) map.set(t.id, t);
    if (modal?.type === 'assign' || modal?.type === 'confirm-assign') {
      for (const t of modal.job.technicians || []) {
        if (!map.has(t.id)) map.set(t.id, t);
      }
    }
    return map;
  }, [assignPoolQuery.data, modal]);

  const assignSelectableTechs = useMemo(() => {
    const q = assignQuery.trim().toLowerCase();
    const jobId =
      modal?.type === 'assign' || modal?.type === 'confirm-assign'
        ? modal.job.id
        : null;
    const checkedOrder = new Map(assignTechIds.map((id, i) => [id, i]));
    const rank = (t: Technician) => {
      if (checkedOrder.has(t.id)) return 0;
      if (userId && t.superior_user_id === userId) return 1;
      return 2;
    };
    return [...assignTechLookup.values()]
      .filter(
        (t) =>
          (t.status === 'available' ||
            t.current_job_id === jobId ||
            assignTechIds.includes(t.id)) &&
          (!q ||
            t.name.toLowerCase().includes(q) ||
            t.sn.toLowerCase().includes(q))
      )
      .sort((a, b) => {
        const ra = rank(a);
        const rb = rank(b);
        if (ra !== rb) return ra - rb;
        if (ra === 0) {
          return (checkedOrder.get(a.id) ?? 0) - (checkedOrder.get(b.id) ?? 0);
        }
        return a.name.localeCompare(b.name, 'id');
      });
  }, [assignTechLookup, assignQuery, assignTechIds, modal, userId]);

  useEffect(() => {
    setAssignPickerPage(1);
  }, [assignQuery]);

  useEffect(() => {
    const totalPages = Math.max(
      1,
      Math.ceil(assignSelectableTechs.length / TECH_PAGE_SIZE)
    );
    setAssignPickerPage((p) => (p > totalPages ? totalPages : p));
  }, [assignSelectableTechs.length, TECH_PAGE_SIZE]);

  const assignPickerTotalPages = Math.max(
    1,
    Math.ceil(assignSelectableTechs.length / TECH_PAGE_SIZE)
  );
  const assignPickerPageSafe = Math.min(
    assignPickerPage,
    assignPickerTotalPages
  );
  const pagedAssignTechs = assignSelectableTechs.slice(
    (assignPickerPageSafe - 1) * TECH_PAGE_SIZE,
    assignPickerPageSafe * TECH_PAGE_SIZE
  );

  const planMpSelectedIds =
    modal?.type === 'handover-plan-mp'
      ? planMpStagingIds
      : handoverFormEditor?.draft.plan_technician_ids || [];

  const planMpSelectableTechs = useMemo(() => {
    type PlanMpTech = {
      id: string;
      name: string;
      sn: string;
      superior_user_id: string;
    };
    const map = new Map<string, PlanMpTech>();
    const nextCrewAllow = new Set(
      handoverFormEditor?.draft.next_crew_technician_ids || []
    );
    const limitToNextCrew = nextCrewAllow.size > 0;
    for (const t of planMpPoolQuery.data?.items || []) {
      map.set(t.id, {
        id: t.id,
        name: t.name,
        sn: String(t.sn || ''),
        superior_user_id: String(t.superior_user_id || ''),
      });
    }
    for (const t of data?.technicians || []) {
      if (
        !map.has(t.id) &&
        (planMpSelectedIds.includes(t.id) || nextCrewAllow.has(t.id))
      ) {
        map.set(t.id, {
          id: t.id,
          name: t.name,
          sn: String(t.sn || ''),
          superior_user_id: String(t.superior_user_id || ''),
        });
      }
    }
    for (const id of planMpSelectedIds) {
      if (!map.has(id)) {
        map.set(id, { id, name: id, sn: '', superior_user_id: '' });
      }
    }
    const q = planMpQuery.trim().toLowerCase();
    const checkedOrder = new Map(planMpSelectedIds.map((id, i) => [id, i]));
    const rank = (t: PlanMpTech) => {
      if (checkedOrder.has(t.id)) return 0;
      if (userId && t.superior_user_id === userId) return 1;
      return 2;
    };
    return [...map.values()]
      .filter(
        (t) =>
          planMpSelectedIds.includes(t.id) ||
          (limitToNextCrew
            ? nextCrewAllow.has(t.id)
            : (planMpPoolQuery.data?.items || []).some((x) => x.id === t.id))
      )
      .filter(
        (t) =>
          !q ||
          t.name.toLowerCase().includes(q) ||
          t.sn.toLowerCase().includes(q)
      )
      .sort((a, b) => {
        const ra = rank(a);
        const rb = rank(b);
        if (ra !== rb) return ra - rb;
        if (ra === 0) {
          return (checkedOrder.get(a.id) ?? 0) - (checkedOrder.get(b.id) ?? 0);
        }
        return a.name.localeCompare(b.name, 'id');
      });
  }, [
    planMpPoolQuery.data,
    planMpSelectedIds,
    planMpQuery,
    data?.technicians,
    userId,
    handoverFormEditor?.draft.next_crew_technician_ids,
  ]);

  useEffect(() => {
    setPlanMpPage(1);
  }, [planMpQuery]);

  useEffect(() => {
    const totalPages = Math.max(
      1,
      Math.ceil(planMpSelectableTechs.length / TECH_PAGE_SIZE)
    );
    setPlanMpPage((p) => (p > totalPages ? totalPages : p));
  }, [planMpSelectableTechs.length, TECH_PAGE_SIZE]);

  const planMpTotalPages = Math.max(
    1,
    Math.ceil(planMpSelectableTechs.length / TECH_PAGE_SIZE)
  );
  const planMpPageSafe = Math.min(planMpPage, planMpTotalPages);
  const pagedPlanMpTechs = planMpSelectableTechs.slice(
    (planMpPageSafe - 1) * TECH_PAGE_SIZE,
    planMpPageSafe * TECH_PAGE_SIZE
  );

  const planMpDraftSummary = useMemo(() => {
    const ids = handoverFormEditor?.draft.plan_technician_ids || [];
    if (!ids.length) return '';
    const byId = new Map<string, string>();
    for (const t of data?.technicians || []) byId.set(t.id, t.name);
    for (const t of planMpPoolQuery.data?.items || []) {
      if (!byId.has(t.id)) byId.set(t.id, t.name);
    }
    return ids.map((id) => byId.get(id) || id).join(', ');
  }, [
    handoverFormEditor?.draft.plan_technician_ids,
    data?.technicians,
    planMpPoolQuery.data,
  ]);

  const nextCrewSelectedIds =
    modal?.type === 'handover-next-crew'
      ? nextCrewStagingIds
      : handoverFormEditor?.draft.next_crew_technician_ids || [];

  const nextCrewSelectableTechs = useMemo(() => {
    type NextCrewTech = {
      id: string;
      name: string;
      sn: string;
      superior_user_id: string;
    };
    const map = new Map<string, NextCrewTech>();
    const job =
      modal?.type === 'handover-next-crew'
        ? modal.job
        : handoverFormEditor
        ? (data?.jobs || []).find((j) => j.id === handoverFormEditor.jobId) ||
          null
        : null;
    const foreman = job
      ? String(job.delegated_to_user_id || '').trim() ||
        String(job.assigned_by_user_id || '').trim()
      : '';
    for (const t of nextCrewPoolQuery.data?.items || []) {
      map.set(t.id, {
        id: t.id,
        name: t.name,
        sn: String(t.sn || ''),
        superior_user_id: String(t.superior_user_id || ''),
      });
    }
    for (const t of data?.technicians || []) {
      if (!map.has(t.id)) {
        map.set(t.id, {
          id: t.id,
          name: t.name,
          sn: String(t.sn || ''),
          superior_user_id: String(t.superior_user_id || ''),
        });
      }
    }
    for (const id of nextCrewSelectedIds) {
      if (!map.has(id)) {
        map.set(id, { id, name: id, sn: '', superior_user_id: '' });
      }
    }
    const q = nextCrewQuery.trim().toLowerCase();
    const checkedOrder = new Map(nextCrewSelectedIds.map((id, i) => [id, i]));
    const rank = (t: NextCrewTech) => {
      if (checkedOrder.has(t.id)) return 0;
      if (foreman && t.superior_user_id === foreman) return 1;
      return 2;
    };
    return [...map.values()]
      .filter(
        (t) =>
          nextCrewSelectedIds.includes(t.id) ||
          !foreman ||
          t.superior_user_id === foreman ||
          (nextCrewPoolQuery.data?.items || []).some((x) => x.id === t.id)
      )
      .filter(
        (t) =>
          !q ||
          t.name.toLowerCase().includes(q) ||
          t.sn.toLowerCase().includes(q)
      )
      .sort((a, b) => {
        const ra = rank(a);
        const rb = rank(b);
        if (ra !== rb) return ra - rb;
        if (ra === 0) {
          return (checkedOrder.get(a.id) ?? 0) - (checkedOrder.get(b.id) ?? 0);
        }
        return a.name.localeCompare(b.name, 'id');
      });
  }, [
    nextCrewPoolQuery.data,
    nextCrewSelectedIds,
    nextCrewQuery,
    data?.technicians,
    data?.jobs,
    modal,
    handoverFormEditor,
  ]);

  useEffect(() => {
    setNextCrewPage(1);
  }, [nextCrewQuery]);

  useEffect(() => {
    const totalPages = Math.max(
      1,
      Math.ceil(nextCrewSelectableTechs.length / TECH_PAGE_SIZE)
    );
    setNextCrewPage((p) => (p > totalPages ? totalPages : p));
  }, [nextCrewSelectableTechs.length, TECH_PAGE_SIZE]);

  const nextCrewTotalPages = Math.max(
    1,
    Math.ceil(nextCrewSelectableTechs.length / TECH_PAGE_SIZE)
  );
  const nextCrewPageSafe = Math.min(nextCrewPage, nextCrewTotalPages);
  const pagedNextCrewTechs = nextCrewSelectableTechs.slice(
    (nextCrewPageSafe - 1) * TECH_PAGE_SIZE,
    nextCrewPageSafe * TECH_PAGE_SIZE
  );

  const nextCrewDraftSummary = useMemo(() => {
    const ids = handoverFormEditor?.draft.next_crew_technician_ids || [];
    if (!ids.length) return '';
    const byId = new Map<string, string>();
    for (const t of data?.technicians || []) byId.set(t.id, t.name);
    for (const t of nextCrewPoolQuery.data?.items || []) {
      if (!byId.has(t.id)) byId.set(t.id, t.name);
    }
    return ids.map((id) => byId.get(id) || id).join(', ');
  }, [
    handoverFormEditor?.draft.next_crew_technician_ids,
    data?.technicians,
    nextCrewPoolQuery.data,
  ]);

  const nowCrewSelectedIds =
    modal?.type === 'handover-now-crew'
      ? nowCrewStagingIds
      : handoverFormEditor?.draft.now_crew_technician_ids || [];

  const nowCrewSelectableTechs = useMemo(() => {
    type NowCrewTech = {
      id: string;
      name: string;
      sn: string;
      superior_user_id: string;
    };
    const map = new Map<string, NowCrewTech>();
    const job =
      modal?.type === 'handover-now-crew'
        ? modal.job
        : handoverFormEditor
        ? (data?.jobs || []).find((j) => j.id === handoverFormEditor.jobId) ||
          null
        : null;
    const foreman = job
      ? String(job.delegated_to_user_id || '').trim() ||
        String(job.assigned_by_user_id || '').trim()
      : '';
    for (const t of nextCrewPoolQuery.data?.items || []) {
      map.set(t.id, {
        id: t.id,
        name: t.name,
        sn: String(t.sn || ''),
        superior_user_id: String(t.superior_user_id || ''),
      });
    }
    for (const t of data?.technicians || []) {
      if (!map.has(t.id)) {
        map.set(t.id, {
          id: t.id,
          name: t.name,
          sn: String(t.sn || ''),
          superior_user_id: String(t.superior_user_id || ''),
        });
      }
    }
    for (const id of nowCrewSelectedIds) {
      if (!map.has(id)) {
        map.set(id, { id, name: id, sn: '', superior_user_id: '' });
      }
    }
    const q = nowCrewQuery.trim().toLowerCase();
    const checkedOrder = new Map(nowCrewSelectedIds.map((id, i) => [id, i]));
    const rank = (t: NowCrewTech) => {
      if (checkedOrder.has(t.id)) return 0;
      if (foreman && t.superior_user_id === foreman) return 1;
      return 2;
    };
    return [...map.values()]
      .filter(
        (t) =>
          nowCrewSelectedIds.includes(t.id) ||
          !foreman ||
          t.superior_user_id === foreman ||
          (nextCrewPoolQuery.data?.items || []).some((x) => x.id === t.id)
      )
      .filter(
        (t) =>
          !q ||
          t.name.toLowerCase().includes(q) ||
          t.sn.toLowerCase().includes(q)
      )
      .sort((a, b) => {
        const ra = rank(a);
        const rb = rank(b);
        if (ra !== rb) return ra - rb;
        if (ra === 0) {
          return (checkedOrder.get(a.id) ?? 0) - (checkedOrder.get(b.id) ?? 0);
        }
        return a.name.localeCompare(b.name, 'id');
      });
  }, [
    nextCrewPoolQuery.data,
    nowCrewSelectedIds,
    nowCrewQuery,
    data?.technicians,
    data?.jobs,
    modal,
    handoverFormEditor,
  ]);

  useEffect(() => {
    setNowCrewPage(1);
  }, [nowCrewQuery]);

  useEffect(() => {
    const totalPages = Math.max(
      1,
      Math.ceil(nowCrewSelectableTechs.length / TECH_PAGE_SIZE)
    );
    setNowCrewPage((p) => (p > totalPages ? totalPages : p));
  }, [nowCrewSelectableTechs.length, TECH_PAGE_SIZE]);

  const nowCrewTotalPages = Math.max(
    1,
    Math.ceil(nowCrewSelectableTechs.length / TECH_PAGE_SIZE)
  );
  const nowCrewPageSafe = Math.min(nowCrewPage, nowCrewTotalPages);
  const pagedNowCrewTechs = nowCrewSelectableTechs.slice(
    (nowCrewPageSafe - 1) * TECH_PAGE_SIZE,
    nowCrewPageSafe * TECH_PAGE_SIZE
  );

  const nowCrewDraftSummary = useMemo(() => {
    const ids = handoverFormEditor?.draft.now_crew_technician_ids || [];
    if (!ids.length) return '';
    const byId = new Map<string, string>();
    for (const t of data?.technicians || []) byId.set(t.id, t.name);
    for (const t of nextCrewPoolQuery.data?.items || []) {
      if (!byId.has(t.id)) byId.set(t.id, t.name);
    }
    return ids.map((id) => byId.get(id) || id).join(', ');
  }, [
    handoverFormEditor?.draft.now_crew_technician_ids,
    data?.technicians,
    nextCrewPoolQuery.data,
  ]);

  const prevMpSelectedIds =
    modal?.type === 'handover-prev-mp'
      ? prevMpStagingIds
      : handoverFormEditor?.draft.prev_mp_technician_ids || [];

  const prevMpSelectableTechs = useMemo(() => {
    type PrevMpTech = {
      id: string;
      name: string;
      sn: string;
    };
    const map = new Map<string, PrevMpTech>();
    const job =
      modal?.type === 'handover-prev-mp'
        ? modal.job
        : handoverFormEditor
        ? (data?.jobs || []).find((j) => j.id === handoverFormEditor.jobId) ||
          null
        : null;
    const assigneeIds = new Set(job ? assigneeIdsFromJob(job) : []);
    for (const t of nextCrewPoolQuery.data?.items || []) {
      map.set(t.id, {
        id: t.id,
        name: t.name,
        sn: String(t.sn || ''),
      });
    }
    for (const t of data?.technicians || []) {
      if (!map.has(t.id)) {
        map.set(t.id, {
          id: t.id,
          name: t.name,
          sn: String(t.sn || ''),
        });
      }
    }
    if (job?.technicians) {
      for (const t of job.technicians) {
        if (!map.has(t.id)) {
          map.set(t.id, {
            id: t.id,
            name: t.name,
            sn: String(t.sn || ''),
          });
        }
      }
    }
    for (const id of prevMpSelectedIds) {
      if (!map.has(id)) {
        map.set(id, { id, name: id, sn: '' });
      }
    }
    const q = prevMpQuery.trim().toLowerCase();
    const checkedOrder = new Map(prevMpSelectedIds.map((id, i) => [id, i]));
    const rank = (t: PrevMpTech) => {
      if (checkedOrder.has(t.id)) return 0;
      if (assigneeIds.has(t.id)) return 1;
      return 2;
    };
    return [...map.values()]
      .filter(
        (t) =>
          !q ||
          t.name.toLowerCase().includes(q) ||
          t.sn.toLowerCase().includes(q)
      )
      .sort((a, b) => {
        const ra = rank(a);
        const rb = rank(b);
        if (ra !== rb) return ra - rb;
        if (ra === 0) {
          return (checkedOrder.get(a.id) ?? 0) - (checkedOrder.get(b.id) ?? 0);
        }
        return a.name.localeCompare(b.name, 'id');
      });
  }, [
    nextCrewPoolQuery.data,
    prevMpSelectedIds,
    prevMpQuery,
    data?.technicians,
    data?.jobs,
    modal,
    handoverFormEditor,
  ]);

  useEffect(() => {
    setPrevMpPage(1);
  }, [prevMpQuery]);

  useEffect(() => {
    const totalPages = Math.max(
      1,
      Math.ceil(prevMpSelectableTechs.length / TECH_PAGE_SIZE)
    );
    setPrevMpPage((p) => (p > totalPages ? totalPages : p));
  }, [prevMpSelectableTechs.length, TECH_PAGE_SIZE]);

  const prevMpTotalPages = Math.max(
    1,
    Math.ceil(prevMpSelectableTechs.length / TECH_PAGE_SIZE)
  );
  const prevMpPageSafe = Math.min(prevMpPage, prevMpTotalPages);
  const pagedPrevMpTechs = prevMpSelectableTechs.slice(
    (prevMpPageSafe - 1) * TECH_PAGE_SIZE,
    prevMpPageSafe * TECH_PAGE_SIZE
  );

  const prevMpDraftSummary = useMemo(() => {
    const ids = handoverFormEditor?.draft.prev_mp_technician_ids || [];
    if (!ids.length) return '';
    const byId = new Map<string, string>();
    for (const t of data?.technicians || []) byId.set(t.id, t.name);
    for (const t of nextCrewPoolQuery.data?.items || []) {
      if (!byId.has(t.id)) byId.set(t.id, t.name);
    }
    return ids.map((id) => byId.get(id) || id).join(', ');
  }, [
    handoverFormEditor?.draft.prev_mp_technician_ids,
    data?.technicians,
    nextCrewPoolQuery.data,
  ]);

  const attendanceTechListQuery = useTechniciansList({
    status: 'all',
    page: 1,
    limit: 500,
    enabled: modal?.type === 'attendance' || modal?.type === 'attendance-form',
  });
  const attendanceTechnicians = attendanceTechListQuery.data?.items || [];

  const masterTechListQuery = useTechniciansList({
    status: 'all',
    page: masterTechPage,
    limit: MASTER_PAGE_SIZE,
    q: masterTechQuery,
    enabled: modal?.type === 'techs',
  });
  const pagedMasterTechs = masterTechListQuery.data?.items || [];
  const masterTechTotal = masterTechListQuery.data?.total ?? 0;
  const masterTechTotalPages = masterTechListQuery.data?.totalPages ?? 1;
  const masterTechPageSafe = Math.min(masterTechPage, masterTechTotalPages);

  useEffect(() => {
    if (modal?.type !== 'units') {
      setUnitDraft('');
      setUnitQuery('');
      setUnitMasterPage(1);
    }
    if (modal?.type !== 'templates') {
      setTemplateDraft('');
      setTemplateQuery('');
      setTemplateCategoryFilter('');
      setTemplateMasterPage(1);
      setTemplateCloneId('');
      setTemplateImportMsg('');
    }
    if (modal?.type !== 'techs') {
      setMasterTechDraft('');
      setMasterTechQuery('');
      setMasterTechPage(1);
    }
    if (modal?.type !== 'attendance') {
      setAttendanceDraft('');
      setAttendanceQuery('');
      setAttendancePage(1);
      setAttendanceImportMsg('');
    }
  }, [modal?.type]);

  const filteredUnits = useMemo(() => {
    const units = data?.units || [];
    const q = unitQuery.trim().toLowerCase();
    if (!q) return units;
    return units.filter(
      (u) =>
        u.code.toLowerCase().includes(q) ||
        u.name.toLowerCase().includes(q) ||
        (u.serial_number || '').toLowerCase().includes(q)
    );
  }, [data?.units, unitQuery]);

  useEffect(() => {
    setUnitMasterPage(1);
  }, [unitQuery]);

  useEffect(() => {
    const totalPages = Math.max(
      1,
      Math.ceil(filteredUnits.length / MASTER_PAGE_SIZE)
    );
    setUnitMasterPage((p) => (p > totalPages ? totalPages : p));
  }, [filteredUnits.length]);

  const unitMasterTotalPages = Math.max(
    1,
    Math.ceil(filteredUnits.length / MASTER_PAGE_SIZE)
  );
  const unitMasterPageSafe = Math.min(unitMasterPage, unitMasterTotalPages);
  const pagedUnits = filteredUnits.slice(
    (unitMasterPageSafe - 1) * MASTER_PAGE_SIZE,
    unitMasterPageSafe * MASTER_PAGE_SIZE
  );

  function applyUnitSearch() {
    setUnitQuery(unitDraft.trim());
  }

  function clearUnitSearch() {
    setUnitDraft('');
    setUnitQuery('');
  }

  const handoverToFiltered = useMemo(() => {
    const q = handoverToQuery.trim().toLowerCase();
    if (!q) return handoverRecipientOptions;
    return handoverRecipientOptions.filter((u) =>
      [u.name, u.username, u.email, u.phone, u.level]
        .join(' ')
        .toLowerCase()
        .includes(q)
    );
  }, [handoverRecipientOptions, handoverToQuery]);

  useEffect(() => {
    setHandoverToPage(1);
  }, [handoverToQuery]);

  useEffect(() => {
    const totalPages = Math.max(
      1,
      Math.ceil(handoverToFiltered.length / TECH_PAGE_SIZE)
    );
    setHandoverToPage((p) => (p > totalPages ? totalPages : p));
  }, [handoverToFiltered.length, TECH_PAGE_SIZE]);

  const handoverToTotalPages = Math.max(
    1,
    Math.ceil(handoverToFiltered.length / TECH_PAGE_SIZE)
  );
  const handoverToPageSafe = Math.min(handoverToPage, handoverToTotalPages);
  const pagedHandoverTo = handoverToFiltered.slice(
    (handoverToPageSafe - 1) * TECH_PAGE_SIZE,
    handoverToPageSafe * TECH_PAGE_SIZE
  );

  const filteredMasterTemplates = useMemo(() => {
    const q = templateQuery.trim().toLowerCase();
    return masterTemplates.filter((tpl) => {
      if (templateCategoryFilter && tpl.category !== templateCategoryFilter) {
        return false;
      }
      if (!q) return true;
      return (
        tpl.name.toLowerCase().includes(q) ||
        tpl.id.toLowerCase().includes(q) ||
        tpl.category.toLowerCase().includes(q)
      );
    });
  }, [masterTemplates, templateQuery, templateCategoryFilter]);

  useEffect(() => {
    setTemplateMasterPage(1);
  }, [templateQuery, templateCategoryFilter]);

  useEffect(() => {
    const totalPages = Math.max(
      1,
      Math.ceil(filteredMasterTemplates.length / MASTER_PAGE_SIZE)
    );
    setTemplateMasterPage((p) => (p > totalPages ? totalPages : p));
  }, [filteredMasterTemplates.length]);

  const templateMasterTotalPages = Math.max(
    1,
    Math.ceil(filteredMasterTemplates.length / MASTER_PAGE_SIZE)
  );
  const templateMasterPageSafe = Math.min(
    templateMasterPage,
    templateMasterTotalPages
  );
  const pagedMasterTemplates = filteredMasterTemplates.slice(
    (templateMasterPageSafe - 1) * MASTER_PAGE_SIZE,
    templateMasterPageSafe * MASTER_PAGE_SIZE
  );

  const templateFormStdMinutes = useMemo(
    () =>
      templateForm.steps.reduce(
        (sum, s) => sum + Math.max(0, Number(s.std_minutes) || 0),
        0
      ),
    [templateForm.steps]
  );

  function applyTemplateSearch() {
    setTemplateQuery(templateDraft.trim());
  }

  function clearTemplateSearch() {
    setTemplateDraft('');
    setTemplateQuery('');
  }

  function applyMasterTechSearch() {
    setMasterTechQuery(masterTechDraft.trim());
    setMasterTechPage(1);
  }

  function clearMasterTechSearch() {
    setMasterTechDraft('');
    setMasterTechQuery('');
  }

  useEffect(() => {
    setMasterTechPage(1);
  }, [masterTechQuery]);

  const filteredMasterUsers = useMemo(() => {
    const q = masterUserQuery.trim().toLowerCase();
    if (!q) return appUsers;
    return appUsers.filter((u) => {
      const shiftText = shiftLabelForUser(u.shift_id).toLowerCase();
      return (
        u.username.toLowerCase().includes(q) ||
        u.name.toLowerCase().includes(q) ||
        (u.email || '').toLowerCase().includes(q) ||
        (u.phone || '').toLowerCase().includes(q) ||
        shiftText.includes(q)
      );
    });
  }, [appUsers, masterUserQuery, masterShifts]);

  useEffect(() => {
    setMasterUserPage(1);
  }, [masterUserQuery]);

  useEffect(() => {
    const totalPages = Math.max(
      1,
      Math.ceil(filteredMasterUsers.length / MASTER_PAGE_SIZE)
    );
    setMasterUserPage((p) => (p > totalPages ? totalPages : p));
  }, [filteredMasterUsers.length]);

  const masterUserTotalPages = Math.max(
    1,
    Math.ceil(filteredMasterUsers.length / MASTER_PAGE_SIZE)
  );
  const masterUserPageSafe = Math.min(masterUserPage, masterUserTotalPages);
  const pagedMasterUsers = filteredMasterUsers.slice(
    (masterUserPageSafe - 1) * MASTER_PAGE_SIZE,
    masterUserPageSafe * MASTER_PAGE_SIZE
  );

  function applyMasterUserSearch() {
    setMasterUserQuery(masterUserDraft.trim());
  }

  function clearMasterUserSearch() {
    setMasterUserDraft('');
    setMasterUserQuery('');
  }

  const userFormValid =
    userForm.username.trim().length > 0 &&
    (modal?.type === 'user-form' && modal.mode === 'edit'
      ? true
      : userForm.password.length > 0);

  const filteredAttendance = useMemo(() => {
    let rows = data?.attendance || [];
    if (attendanceDateFilter) {
      rows = rows.filter((a) => a.date === attendanceDateFilter);
    }
    const q = attendanceQuery.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter(
      (a) =>
        a.technician_name.toLowerCase().includes(q) ||
        a.pernr.toLowerCase().includes(q) ||
        a.status.toLowerCase().includes(q) ||
        a.absence.toLowerCase().includes(q)
    );
  }, [data?.attendance, attendanceDateFilter, attendanceQuery]);

  useEffect(() => {
    setAttendancePage(1);
  }, [attendanceQuery, attendanceDateFilter]);

  useEffect(() => {
    const totalPages = Math.max(
      1,
      Math.ceil(filteredAttendance.length / MASTER_PAGE_SIZE)
    );
    setAttendancePage((p) => (p > totalPages ? totalPages : p));
  }, [filteredAttendance.length]);

  const attendanceTotalPages = Math.max(
    1,
    Math.ceil(filteredAttendance.length / MASTER_PAGE_SIZE)
  );
  const attendancePageSafe = Math.min(attendancePage, attendanceTotalPages);
  const pagedAttendance = filteredAttendance.slice(
    (attendancePageSafe - 1) * MASTER_PAGE_SIZE,
    attendancePageSafe * MASTER_PAGE_SIZE
  );

  function applyAttendanceSearch() {
    setAttendanceQuery(attendanceDraft.trim());
  }

  function clearAttendanceSearch() {
    setAttendanceDraft('');
    setAttendanceQuery('');
  }

  const attendanceDates = useMemo(() => {
    const set = new Set((data?.attendance || []).map((a) => a.date));
    return [...set].sort((a, b) => b.localeCompare(a));
  }, [data?.attendance]);

  const techFormValid =
    techForm.name.trim().length > 0 &&
    techForm.sn.trim().length > 0 &&
    techForm.badge_id.trim().length > 0 &&
    techForm.email.trim().length > 0 &&
    techForm.phone.trim().length > 0 &&
    (modal?.type !== 'tech-form' ||
      modal.mode !== 'create' ||
      techForm.user_id.trim().length > 0);

  const techAvailableQuery = useTechniciansList({
    status: 'available',
    page: techPage.available,
    limit: TECH_PAGE_SIZE,
    q: techQuery,
    enabled: techStatusFilter === 'all' || techStatusFilter === 'available',
  });
  const techBusyQuery = useTechniciansList({
    status: 'busy',
    page: techPage.busy,
    limit: TECH_PAGE_SIZE,
    q: techQuery,
    enabled: techStatusFilter === 'all' || techStatusFilter === 'busy',
  });
  const techOfflineQuery = useTechniciansList({
    status: 'offline',
    page: techPage.offline,
    limit: TECH_PAGE_SIZE,
    q: techQuery,
    enabled: techStatusFilter === 'all' || techStatusFilter === 'offline',
  });

  const techQueries: Record<
    TechnicianStatus,
    ReturnType<typeof useTechniciansList>
  > = {
    available: techAvailableQuery,
    busy: techBusyQuery,
    offline: techOfflineQuery,
  };

  useEffect(() => {
    setTechPage({ available: 1, busy: 1, offline: 1 });
  }, [techQuery, techStatusFilter]);

  const jobListHasFilter =
    Boolean(jobQuery) ||
    Boolean(jobDeepLink.jobId) ||
    jobOwnershipFilter !== 'all';
  const jobListHasPriorityFilter = Boolean(jobPriorityFilter);
  const liveJobListHasFilter = jobListHasFilter || jobListHasPriorityFilter;

  const showActiveJobs =
    jobSectionFilter === 'all' || jobSectionFilter === 'active';
  const showQueueJobs =
    jobSectionFilter === 'all' || jobSectionFilter === 'queue';
  const showDoneJobs =
    jobSectionFilter === 'all' || jobSectionFilter === 'done';
  const showCancelledJobs =
    jobSectionFilter === 'all' || jobSectionFilter === 'cancelled';

  const activeJobsQuery = useJobsList({
    section: 'active',
    page: activeJobPage,
    limit: JOB_PAGE_SIZE,
    q: jobQuery,
    ownership: jobOwnershipFilter,
    priority: jobPriorityFilter,
    jobId: jobDeepLink.jobId,
    enabled: showActiveJobs,
  });
  const queueJobsQuery = useJobsList({
    section: 'queue',
    page: queueJobPage,
    limit: JOB_PAGE_SIZE,
    q: jobQuery,
    ownership: jobOwnershipFilter,
    priority: jobPriorityFilter,
    jobId: jobDeepLink.jobId,
    enabled: showQueueJobs,
  });
  const completedJobsQuery = useJobsList({
    section: 'done',
    page: completedJobPage,
    limit: JOB_PAGE_SIZE,
    q: jobQuery,
    ownership: jobOwnershipFilter,
    jobId: jobDeepLink.jobId,
    enabled: showDoneJobs,
    cursor: completedJobCursors[completedJobPage - 1] ?? null,
  });
  const cancelledJobsQuery = useJobsList({
    section: 'cancelled',
    page: cancelledJobPage,
    limit: JOB_PAGE_SIZE,
    q: jobQuery,
    ownership: jobOwnershipFilter,
    jobId: jobDeepLink.jobId,
    enabled: showCancelledJobs,
    cursor: cancelledJobCursors[cancelledJobPage - 1] ?? null,
  });
  const handoversMasterQuery = useJobsList({
    section: 'active',
    page: handoversMasterPage,
    limit: MASTER_PAGE_SIZE,
    q: handoversMasterQ,
    ownership: 'all',
    enabled: isLoggedIn && (modal?.type === 'handovers' || handoversMasterOpen),
  });
  const handoversMasterJobs = handoversMasterQuery.data?.items || [];
  const handoversMasterTotalPages = Math.max(
    1,
    handoversMasterQuery.data?.totalPages ?? 1
  );
  const handoversMasterPageSafe = Math.min(
    handoversMasterPage,
    handoversMasterTotalPages
  );

  useEffect(() => {
    setHandoversMasterPage((p) =>
      p > handoversMasterTotalPages ? handoversMasterTotalPages : p
    );
  }, [handoversMasterTotalPages]);

  useEffect(() => {
    if (!handoversMasterOpen) return;
    let cancelled = false;
    (async () => {
      try {
        const list = await api<Array<AppUserPublic & { shift_name?: string }>>(
          '/api/users/handover-recipients?include_inactive=1'
        );
        if (!cancelled) setHandoverShiftLookup(list);
      } catch {
        if (!cancelled) setHandoverShiftLookup([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [handoversMasterOpen]);

  const handoverShiftLabelByUserId = useMemo(() => {
    const out: Record<string, string> = {};
    for (const u of handoverShiftLookup) {
      const id = String(u.id || '').trim();
      if (!id) continue;
      const label = String(u.shift_name || '').trim();
      if (label) out[id] = label;
    }
    return out;
  }, [handoverShiftLookup]);

  const sliderJobsQuery = useActiveJobsSlider({
    q: jobQuery,
    ownership: jobOwnershipFilter,
    priority: jobPriorityFilter,
    jobId: jobDeepLink.jobId,
    enabled: isLoggedIn,
  });

  const activeJobs = activeJobsQuery.data?.items || [];
  const queuedJobs = queueJobsQuery.data?.items || [];
  const completedJobs = completedJobsQuery.data?.items || [];
  const historyJobs = cancelledJobsQuery.data?.items || [];
  const sliderJobs = sliderJobsQuery.data?.items || activeJobs;

  const activeJobTotalPages = activeJobsQuery.data?.totalPages ?? 1;
  const activeJobPageSafe = Math.min(activeJobPage, activeJobTotalPages);
  const queueJobTotalPages = queueJobsQuery.data?.totalPages ?? 1;
  const queueJobPageSafe = Math.min(queueJobPage, queueJobTotalPages);
  const completedJobTotalPages = completedJobsQuery.data?.totalPages ?? 1;
  const completedJobTotal = completedJobsQuery.data?.total ?? 0;
  const completedJobHasNext = Boolean(completedJobsQuery.data?.nextCursor);
  const cancelledJobTotalPages = cancelledJobsQuery.data?.totalPages ?? 1;
  const cancelledJobTotal = cancelledJobsQuery.data?.total ?? 0;
  const cancelledJobHasNext = Boolean(cancelledJobsQuery.data?.nextCursor);

  const jobMap = useMemo(() => {
    const merged = [
      ...activeJobs,
      ...queuedJobs,
      ...sliderJobs,
      ...completedJobs,
      ...historyJobs,
    ];
    return Object.fromEntries(merged.map((j) => [j.id, j]));
  }, [activeJobs, queuedJobs, sliderJobs, completedJobs, historyJobs]);

  useEffect(() => {
    const jobId = jobDeepLink.jobId;
    if (!jobId) {
      clearDeepLinkScroll();
      return;
    }
    if (!jobDeepLink.ready) return;
    const key = deepLinkScrollKey(jobId, jobDeepLink.focus);
    if (peekDeepLinkScrollKey() === key) return;

    let cancelled = false;
    let attempts = 0;
    const visible = (id: string) => {
      const nodes = document.querySelectorAll(`#${CSS.escape(id)}`);
      return (
        [...nodes].find((node) => {
          const html = node as HTMLElement;
          return html.offsetParent !== null || html.getClientRects().length > 0;
        }) || (nodes[0] as HTMLElement | undefined)
      );
    };
    const findEl = () => {
      if (jobDeepLink.focus === 'handover') {
        return visible(`job-handover-${jobId}`) || visible(`job-${jobId}`);
      }
      return visible(`job-${jobId}`);
    };
    const tryScroll = () => {
      if (cancelled || peekDeepLinkScrollKey() === key) return;
      const el = findEl();
      if (el) {
        markDeepLinkScrolled(key);
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return;
      }
      attempts += 1;
      if (attempts < 40) window.setTimeout(tryScroll, 50);
    };
    tryScroll();
    return () => {
      cancelled = true;
    };
  }, [
    jobDeepLink.jobId,
    jobDeepLink.ready,
    jobDeepLink.focus,
    jobDeepLink.scrollGen,
  ]);

  useEffect(() => {
    setActiveJobPage(1);
    setQueueJobPage(1);
    setCompletedJobPage(1);
    setCompletedJobCursors([null]);
    setCancelledJobPage(1);
    setCancelledJobCursors([null]);
  }, [
    jobQuery,
    jobSectionFilter,
    jobOwnershipMine,
    jobOwnershipDelegated,
    jobPriorityFilter,
    jobDeepLink.jobId,
  ]);

  function goCompletedArchiveNext() {
    const next = completedJobsQuery.data?.nextCursor;
    if (!next) return;
    setCompletedJobCursors((c) => [...c, next]);
    setCompletedJobPage((p) => p + 1);
  }

  function goCompletedArchivePrev() {
    if (completedJobPage <= 1) return;
    setCompletedJobCursors((c) => c.slice(0, -1));
    setCompletedJobPage((p) => p - 1);
  }

  function goCancelledArchiveNext() {
    const next = cancelledJobsQuery.data?.nextCursor;
    if (!next) return;
    setCancelledJobCursors((c) => [...c, next]);
    setCancelledJobPage((p) => p + 1);
  }

  function goCancelledArchivePrev() {
    if (cancelledJobPage <= 1) return;
    setCancelledJobCursors((c) => c.slice(0, -1));
    setCancelledJobPage((p) => p - 1);
  }

  async function runAction(
    jobId: string,
    action: string,
    payload?: Record<string, unknown>
  ) {
    setBusy(true);
    setError('');
    try {
      await jobActionMutation.mutateAsync({ jobId, action, payload });
      if (action === 'start_steps' || action === 'start_step') {
        setSelectedStepsByJob((prev) => {
          const next = { ...prev };
          delete next[jobId];
          return next;
        });
      }
      closeModal();
      if (action === 'assign') {
        clearJobSearch();
        setJobSectionFilter('active');
        setJobOwnershipMine(false);
        setJobOwnershipDelegated(false);
        setJobPriorityFilter('');
        jobDeepLink.open(jobId);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Aksi gagal');
    } finally {
      setBusy(false);
    }
  }

  function initStepTechnicianIds(
    job: JobWithDetails,
    step: JobWithDetails['steps'][0]
  ) {
    setStepTechnicianIds(
      displayStepTechnicianIds(step, assignedTechnicianIds(job))
    );
  }

  function toggleStepTechnician(id: string) {
    setStepTechnicianIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  }

  function renderStepTechnicianPicker(
    job: JobWithDetails,
    opts?: { locked?: boolean }
  ) {
    const assigned = new Set(assignedTechnicianIds(job));
    const byId = new Map<string, (typeof job.technicians)[number]>();
    for (const t of job.technician_index || []) {
      if (t?.id) byId.set(t.id, t);
    }
    for (const t of job.technicians || []) {
      if (t?.id) byId.set(t.id, t);
    }
    const techs = [...byId.values()].filter(
      (t) => assigned.has(t.id) || stepTechnicianIds.includes(t.id)
    );
    if (!techs.length) return null;
    return (
      <div className='check-list' style={{ margin: '0 0 16px' }}>
        <p
          style={{
            color: 'var(--muted)',
            fontSize: '0.85rem',
            margin: '0 0 8px',
          }}
        >
          {t('job.stepTechniciansHint')}
        </p>
        {techs.map((tech) => (
          <label className='check-item' key={tech.id}>
            <input
              type='checkbox'
              checked={stepTechnicianIds.includes(tech.id)}
              disabled={busy || Boolean(opts?.locked)}
              onChange={() => toggleStepTechnician(tech.id)}
            />
            <span>
              {tech.name}
              {tech.sn ? (
                <span style={{ color: 'var(--muted)' }}> — {tech.sn}</span>
              ) : null}
              {!assigned.has(tech.id) ? (
                <span style={{ color: 'var(--muted)' }}> · sebelumnya</span>
              ) : null}
            </span>
          </label>
        ))}
      </div>
    );
  }

  function toggleStepSelect(jobId: string, stepId: string, checked: boolean) {
    setSelectedStepsByJob((prev) => {
      const cur = new Set(prev[jobId] || []);
      if (checked) cur.add(stepId);
      else cur.delete(stepId);
      return { ...prev, [jobId]: Array.from(cur) };
    });
  }

  function getHandoverDraft(job: JobWithDetails) {
    const d = handoverDraftByJob[job.id];
    const fallback = currentHandoverFrom();
    return {
      title: d?.title || '',
      note: d?.note || '',
      from_name: d ? d.from_name : fallback.from_name,
      from_user_id: d ? d.from_user_id : fallback.from_user_id,
      to_name: d?.to_name || '',
      to_user_id: d?.to_user_id || '',
    };
  }

  function handoversFromServer(job: JobWithDetails): HandoverLocalRow[] {
    return (job.handovers || []).map((h) => ({
      key: h.id,
      id: h.id,
      title: h.title,
      shift_date: h.shift_date || '',
      from_name: h.from_name || h.user_name || '',
      from_user_id: h.from_user_id || h.user_id || '',
      from_shift_name: h.from_shift_name || '',
      to_name: h.to_name || '',
      to_user_id: h.to_user_id || '',
      to_shift_name: h.to_shift_name || '',
      note: h.note,
      progress_text: h.progress_text || '',
      handover_text: h.handover_text || '',
      plan_technician_ids: h.plan_technician_ids || [],
      next_crew_technician_ids: h.next_crew_technician_ids || [],
      now_crew_technician_ids: h.now_crew_technician_ids || [],
      prev_mp_technician_ids: h.prev_mp_technician_ids || [],
      header_shift_code: h.header_shift_code || '',
      header_next_shift_code: h.header_next_shift_code || '',
      header_period: h.header_period || '',
      done: h.done === '1',
      order: h.order,
    }));
  }

  function getHandoverLocal(job: JobWithDetails): HandoverLocalRow[] {
    return handoverLocalByJob[job.id] || handoversFromServer(job);
  }

  function setHandoverLocal(
    job: JobWithDetails,
    updater: (rows: HandoverLocalRow[]) => HandoverLocalRow[]
  ) {
    setHandoverLocalByJob((prev) => ({
      ...prev,
      [job.id]: updater(prev[job.id] || handoversFromServer(job)),
    }));
  }

  function isHandoverDirty(job: JobWithDetails): boolean {
    const local = handoverLocalByJob[job.id];
    if (!local) return false;
    const server = handoversFromServer(job);
    if (local.length !== server.length) return true;
    if (local.some((r) => !r.id)) return true;
    return local.some((r) => {
      const s = server.find((x) => x.id === r.id);
      if (!s) return true;
      return (
        r.title.trim() !== s.title ||
        r.from_name.trim() !== s.from_name.trim() ||
        r.from_user_id.trim() !== s.from_user_id.trim() ||
        r.to_name.trim() !== s.to_name.trim() ||
        r.to_user_id.trim() !== s.to_user_id.trim() ||
        r.note.trim() !== s.note ||
        r.done !== s.done
      );
    });
  }

  async function addHandover(job: JobWithDetails) {
    const draft = getHandoverDraft(job);
    const title = draft.title.trim();
    if (!title) return;
    setBusy(true);
    setNotePanelBusy({ jobId: job.id, panel: 'handover', action: 'add' });
    setError('');
    try {
      await api(`/api/jobs/${job.id}/handovers`, {
        method: 'POST',
        body: JSON.stringify({
          title,
          from_name: draft.from_name.trim(),
          from_user_id: draft.from_user_id.trim(),
          to_name: draft.to_name.trim(),
          to_user_id: draft.to_user_id.trim(),
          note: draft.note.trim(),
          done: false,
        }),
      });
      setHandoverDraftByJob((prev) => ({
        ...prev,
        [job.id]: emptyHandoverDraft(),
      }));
      setHandoverComposeByJob((prev) => {
        const next = { ...prev };
        delete next[job.id];
        return next;
      });
      await invalidateDashboard();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal tambah handover');
    } finally {
      setBusy(false);
      setNotePanelBusy(null);
    }
  }

  async function saveHandovers(job: JobWithDetails) {
    const local = getHandoverLocal(job);
    const server = handoversFromServer(job);
    const toUpdate = local.filter((r) => {
      if (!r.id) return false;
      const s = server.find((x) => x.id === r.id);
      if (!s) return true;
      return (
        r.title.trim() !== s.title ||
        r.from_name.trim() !== s.from_name.trim() ||
        r.from_user_id.trim() !== s.from_user_id.trim() ||
        r.to_name.trim() !== s.to_name.trim() ||
        r.to_user_id.trim() !== s.to_user_id.trim() ||
        r.note.trim() !== s.note ||
        r.done !== s.done
      );
    });
    if (!toUpdate.length) return;

    setBusy(true);
    setNotePanelBusy({ jobId: job.id, panel: 'handover', action: 'save' });
    setError('');
    try {
      for (const row of toUpdate) {
        if (!row.id || !row.title.trim()) continue;
        await api(`/api/jobs/${job.id}/handovers/${row.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            title: row.title.trim(),
            from_name: row.from_name.trim(),
            from_user_id: row.from_user_id.trim(),
            to_name: row.to_name.trim(),
            to_user_id: row.to_user_id.trim(),
            note: row.note.trim(),
            done: row.done,
          }),
        });
      }
      setHandoverLocalByJob((prev) => {
        const next = { ...prev };
        delete next[job.id];
        return next;
      });
      await invalidateDashboard();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal simpan handover');
    } finally {
      setBusy(false);
      setNotePanelBusy(null);
    }
  }

  async function removeHandover(
    jobId: string,
    handoverKey: string,
    handoverId?: string
  ) {
    setBusy(true);
    setNotePanelBusy({ jobId, panel: 'handover', action: 'delete' });
    setError('');
    try {
      if (handoverId) {
        await api(`/api/jobs/${jobId}/handovers/${handoverId}`, {
          method: 'DELETE',
        });
      }
      setHandoverLocalByJob((prev) => {
        const rows = prev[jobId];
        if (!rows) {
          if (!handoverId) return prev;
          const job = jobMap[jobId];
          if (!job) return prev;
          return {
            ...prev,
            [jobId]: handoversFromServer(job).filter(
              (r) => r.id !== handoverId
            ),
          };
        }
        return {
          ...prev,
          [jobId]: rows
            .filter((r) => r.key !== handoverKey)
            .map((r, i) => ({ ...r, order: i + 1 })),
        };
      });
      await invalidateDashboard();
      closeModal();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal hapus handover');
    } finally {
      setBusy(false);
      setNotePanelBusy(null);
    }
  }

  function getPartLoanDraft(jobId: string) {
    return (
      partLoanDraftByJob[jobId] || {
        part_name: '',
        note: '',
        status: 'open' as PartLoanStatus,
      }
    );
  }

  function partLoansFromServer(job: JobWithDetails): PartLoanLocalRow[] {
    return (job.part_loans || []).map((p) => ({
      key: p.id,
      id: p.id,
      part_name: p.part_name,
      note: p.note,
      status: p.status,
      order: p.order,
    }));
  }

  function getPartLoanLocal(job: JobWithDetails): PartLoanLocalRow[] {
    return partLoanLocalByJob[job.id] || partLoansFromServer(job);
  }

  function setPartLoanLocal(
    job: JobWithDetails,
    updater: (rows: PartLoanLocalRow[]) => PartLoanLocalRow[]
  ) {
    setPartLoanLocalByJob((prev) => ({
      ...prev,
      [job.id]: updater(prev[job.id] || partLoansFromServer(job)),
    }));
  }

  function isPartLoanDirty(job: JobWithDetails): boolean {
    const local = partLoanLocalByJob[job.id];
    if (!local) return false;
    const server = partLoansFromServer(job);
    if (local.length !== server.length) return true;
    return local.some((r) => {
      const s = server.find((x) => x.id === r.id);
      if (!s) return true;
      return (
        r.part_name.trim() !== s.part_name ||
        r.note.trim() !== s.note ||
        r.status !== s.status
      );
    });
  }

  async function addPartLoan(job: JobWithDetails) {
    const draft = getPartLoanDraft(job.id);
    const part_name = draft.part_name.trim();
    if (!part_name) return;
    setBusy(true);
    setNotePanelBusy({ jobId: job.id, panel: 'part-loan', action: 'add' });
    setError('');
    try {
      await api(`/api/jobs/${job.id}/part-loans`, {
        method: 'POST',
        body: JSON.stringify({
          part_name,
          note: draft.note.trim(),
          status: 'open',
        }),
      });
      setPartLoanDraftByJob((prev) => ({
        ...prev,
        [job.id]: { part_name: '', note: '', status: 'open' },
      }));
      setPartLoanComposeByJob((prev) => {
        const next = { ...prev };
        delete next[job.id];
        return next;
      });
      await invalidateDashboard();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal tambah peminjaman part');
    } finally {
      setBusy(false);
      setNotePanelBusy(null);
    }
  }

  async function savePartLoans(job: JobWithDetails) {
    const local = getPartLoanLocal(job);
    const server = partLoansFromServer(job);
    const toUpdate = local.filter((r) => {
      if (!r.id) return false;
      const s = server.find((x) => x.id === r.id);
      if (!s) return true;
      return (
        r.part_name.trim() !== s.part_name ||
        r.note.trim() !== s.note ||
        r.status !== s.status
      );
    });
    if (!toUpdate.length) return;

    setBusy(true);
    setNotePanelBusy({ jobId: job.id, panel: 'part-loan', action: 'save' });
    setError('');
    try {
      for (const row of toUpdate) {
        if (!row.id || !row.part_name.trim()) continue;
        await api(`/api/jobs/${job.id}/part-loans/${row.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            part_name: row.part_name.trim(),
            note: row.note.trim(),
            status: row.status,
          }),
        });
      }
      setPartLoanLocalByJob((prev) => {
        const next = { ...prev };
        delete next[job.id];
        return next;
      });
      await invalidateDashboard();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal simpan peminjaman part');
    } finally {
      setBusy(false);
      setNotePanelBusy(null);
    }
  }

  async function removePartLoan(
    jobId: string,
    loanKey: string,
    loanId?: string
  ) {
    setBusy(true);
    setNotePanelBusy({ jobId, panel: 'part-loan', action: 'delete' });
    setError('');
    try {
      if (loanId) {
        await api(`/api/jobs/${jobId}/part-loans/${loanId}`, {
          method: 'DELETE',
        });
      }
      setPartLoanLocalByJob((prev) => {
        const rows = prev[jobId];
        if (!rows) {
          if (!loanId) return prev;
          const job = jobMap[jobId];
          if (!job) return prev;
          return {
            ...prev,
            [jobId]: partLoansFromServer(job).filter((r) => r.id !== loanId),
          };
        }
        return {
          ...prev,
          [jobId]: rows
            .filter((r) => r.key !== loanKey)
            .map((r, i) => ({ ...r, order: i + 1 })),
        };
      });
      await invalidateDashboard();
      closeModal();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal hapus peminjaman part');
    } finally {
      setBusy(false);
      setNotePanelBusy(null);
    }
  }

  async function createJob() {
    if (!jobFormValid) return;
    setBusy(true);
    setError('');
    try {
      const selectedCustomer =
        catalogCustomers.find((c) => c.id === form.customer_id) ||
        masterCustomers.find((c) => c.id === form.customer_id);
      const created = await api<{ id?: string }>('/api/jobs', {
        method: 'POST',
        body: JSON.stringify({
          title: form.title.trim(),
          priority: form.priority,
          unit_id: form.unit_id,
          customer_id: form.customer_id,
          customer: selectedCustomer
            ? `${selectedCustomer.code} — ${selectedCustomer.name}`
            : '',
          smu: form.smu.trim() === '' ? 0 : Number(form.smu),
          arrived_at: form.arrived_at,
          promise_at: form.promise_at,
          est_revision_at: form.est_revision_at,
          release_at: form.release_at,
          description: form.description.trim(),
          estimated_minutes: Number(form.estimated_minutes),
          steps: parseSteps(form.steps),
          template_id: form.template_id || undefined,
          ...jobPhotoActionPayload(),
        }),
      });
      const jobId = String(created?.id || '').trim();
      resetForm();
      setTemplatePreview(null);
      closeModal();
      await invalidateDashboard();
      if (jobId) {
        clearJobSearch();
        setJobSectionFilter('queue');
        setJobOwnershipMine(false);
        setJobOwnershipDelegated(false);
        setJobPriorityFilter('');
        jobDeepLink.open(jobId);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal buat job');
    } finally {
      setBusy(false);
    }
  }

  async function saveEditJob() {
    if (modal?.type !== 'edit' || !jobFormValid) return;
    setBusy(true);
    setError('');
    try {
      const canEditSteps = ['queued', 'assigned'].includes(modal.job.status);
      const selectedCustomer =
        catalogCustomers.find((c) => c.id === form.customer_id) ||
        masterCustomers.find((c) => c.id === form.customer_id);
      await api(`/api/jobs/${modal.job.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          title: form.title.trim(),
          priority: form.priority,
          unit_id: form.unit_id,
          customer_id: form.customer_id,
          customer: selectedCustomer
            ? `${selectedCustomer.code} — ${selectedCustomer.name}`
            : '',
          smu: form.smu.trim() === '' ? 0 : Number(form.smu),
          arrived_at: form.arrived_at,
          promise_at: form.promise_at,
          est_revision_at: form.est_revision_at,
          release_at: form.release_at,
          description: form.description.trim(),
          estimated_minutes: Number(form.estimated_minutes),
          steps: canEditSteps ? parseSteps(form.steps) : undefined,
          ...jobPhotoActionPayload(),
        }),
      });
      closeModal();
      await invalidateDashboard();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal update job');
    } finally {
      setBusy(false);
    }
  }

  async function removeJob() {
    if (modal?.type !== 'delete-job') return;
    const job = modal.job;
    setBusy(true);
    setError('');
    try {
      await api(`/api/jobs/${job.id}`, { method: 'DELETE' });
      closeModal();
      await invalidateDashboard();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal hapus job');
    } finally {
      setBusy(false);
    }
  }

  async function confirmCancelJob() {
    if (modal?.type !== 'cancel-job') return;
    await runAction(modal.job.id, 'cancel');
  }

  async function confirmTechStatus() {
    if (modal?.type !== 'tech-status') return;
    const { tech, nextStatus } = modal;
    setBusy(true);
    setError('');
    try {
      await api(`/api/technicians/${tech.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: nextStatus }),
      });
      closeModal();
      await invalidateDashboard();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal update teknisi');
    } finally {
      setBusy(false);
    }
  }

  const openTechStatusModal = useCallback(
    (tech: Technician) => {
      if (!canSetTechPresence || tech.status === 'busy') return;
      const nextStatus: Exclude<TechnicianStatus, 'busy'> =
        tech.status === 'available' ? 'offline' : 'available';
      setModal({ type: 'tech-status', tech, nextStatus });
    },
    [canSetTechPresence]
  );

  function renderJob(job: JobWithDetails) {
    const customerView = jobDeepLink.customerView;
    const manage = !customerView && canManageJob(job);
    const assignOk = !customerView && canAssignForJob(job);
    const progressOk = !customerView && canProgressForJob(job);
    const notesWriteOk = !customerView && canNotesWriteForJob(job);
    const notesDeleteOk = !customerView && canNotesDeleteForJob(job);
    const handoverOk = notesWriteOk;
    const delegateOk = !customerView && canDelegateForJob(job);
    const jobMapLocal = jobMap;
    const activeStepId = job.steps.find((s) => s.status === 'in_progress')?.id;
    const jobPriority = normalizeJobPriority(job.priority);
    return (
      <article
        className={`job${
          jobDeepLink.jobId && job.id === jobDeepLink.jobId
            ? ' job-deep-link-target'
            : ''
        }`}
        key={job.id}
        id={`job-${job.id}`}
      >
        {!customerView && <SliderActiveStepScroll job={job} />}
        <div className='job-head'>
          <div>
            <div className='job-title-row'>
              {!customerView && (
                <button
                  className='btn btn-icon btn-xs'
                  disabled={busy || !manage}
                  onClick={() => openEdit(job)}
                  aria-label='Edit job'
                  title='Edit'
                >
                  <EditIcon />
                </button>
              )}
              <div className='job-title'>{job.title}</div>
              {jobPriority ? (
                <span
                  className={jobPriorityPillClass(jobPriority)}
                  title={priorityLabel(jobPriority)}
                >
                  {priorityLabel(jobPriority)}
                </span>
              ) : null}
            </div>
            <div className='job-unit'>{job.unit}</div>
            {(() => {
              const customer = String(job.customer || '').trim();
              const smuNum = Number(job.smu || 0);
              const smu = smuNum > 0 ? String(smuNum) : '';
              const arrived = formatHandoverDate(String(job.arrived_at || ''));
              const promise = formatHandoverDate(String(job.promise_at || ''));
              const estRev = formatHandoverDate(
                String(job.est_revision_at || '')
              );
              const release = formatHandoverDate(String(job.release_at || ''));
              const rows: Array<{ label: string; value: string }> = [
                ...(customer
                  ? [{ label: t('job.customer'), value: customer }]
                  : []),
                ...(smu ? [{ label: t('job.smu'), value: smu }] : []),
                ...(arrived
                  ? [{ label: t('job.arrivedAt'), value: arrived }]
                  : []),
                ...(promise
                  ? [{ label: t('job.promiseAt'), value: promise }]
                  : []),
                ...(estRev
                  ? [{ label: t('job.estRevision'), value: estRev }]
                  : []),
                ...(release
                  ? [{ label: t('job.releaseAt'), value: release }]
                  : []),
              ];
              if (!rows.length) return null;
              return (
                <dl className='job-detail-meta'>
                  {rows.map((row) => (
                    <div key={row.label} className='job-detail-meta-row'>
                      <dt>{row.label}:</dt>
                      <dd>{row.value}</dd>
                    </div>
                  ))}
                </dl>
              );
            })()}
            {(job.photos || []).length > 0 ? (
              <div className='job-photo-strip'>
                {job.photos!.map((photo) => (
                  <a
                    key={photo.id}
                    className='job-photo-thumb'
                    href={photo.url || photo.thumb_url}
                    target='_blank'
                    rel='noreferrer'
                    title={t('job.jobPhoto')}
                  >
                    <img
                      src={photo.thumb_url || photo.url}
                      alt=''
                      loading='lazy'
                      decoding='async'
                    />
                  </a>
                ))}
              </div>
            ) : null}
            <div className='job-tech-row'>
              {!customerView &&
                ['queued', 'assigned', 'in_progress', 'paused'].includes(
                  job.status
                ) && (
                  <button
                    className='btn btn-icon btn-xs'
                    disabled={
                      busy ||
                      !assignOk ||
                      (job.status === 'queued' && availableTechs.length === 0)
                    }
                    onClick={() => openAssign(job)}
                    aria-label={
                      job.status === 'queued'
                        ? 'Assign teknisi'
                        : 'Ubah teknisi'
                    }
                    title={
                      !assignOk
                        ? 'Hanya pengendali job / foreman (antrian kosong)'
                        : job.status === 'queued'
                        ? 'Assign teknisi'
                        : 'Ubah teknisi'
                    }
                  >
                    <svg
                      width='14'
                      height='14'
                      viewBox='0 0 24 24'
                      fill='none'
                      stroke='currentColor'
                      strokeWidth='2'
                      strokeLinecap='round'
                      strokeLinejoin='round'
                      aria-hidden='true'
                    >
                      <path d='M12 20h9' />
                      <path d='M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z' />
                    </svg>
                  </button>
                )}
              <div className='tech-names'>
                {job.technicians?.length
                  ? job.technicians.map((t) => t.name).join(', ')
                  : job.technician?.name || 'Belum diassign'}
                {job.technicians?.length > 1
                  ? ` (${job.technicians.length} teknisi)`
                  : ''}
              </div>
            </div>
            {delegateOk && (
              <div className='job-delegate-row'>
                <button
                  type='button'
                  className='btn btn-xs'
                  disabled={busy}
                  onClick={() => void openDelegate(job)}
                  title='Delegasikan ke foreman lain'
                >
                  Delegasi
                </button>
              </div>
            )}
            {(job.assigned_by_user_name || job.delegated_to_user_name) && (
              <p className='job-ownership-meta'>
                {job.assigned_by_user_name
                  ? `Penugas: ${job.assigned_by_user_name}`
                  : ''}
                {job.delegated_to_user_name
                  ? `${job.assigned_by_user_name ? ' · ' : ''}Delegasi: ${
                      job.delegated_to_user_name
                    }`
                  : ''}
              </p>
            )}
          </div>
          {['in_progress', 'paused', 'done'].includes(job.status) && (
            <div className='job-timer-wrap'>
              <LiveTimer job={jobMapLocal[job.id] || job} />
              <div className='job-timer-remain-row'>
                {!customerView && job.status === 'in_progress' && (
                  <button
                    className='btn btn-xs job-timer-action'
                    disabled={busy || !progressOk}
                    onClick={() => setModal({ type: 'pause-job', job })}
                    title={
                      progressOk
                        ? 'Pause job'
                        : 'Hanya pengendali job yang dapat pause job'
                    }
                  >
                    Pause
                  </button>
                )}
                {!customerView && job.status === 'paused' && (
                  <button
                    className='btn btn-primary btn-xs job-timer-action'
                    disabled={busy || !progressOk}
                    onClick={() => setModal({ type: 'resume-job', job })}
                    title={
                      progressOk
                        ? 'Resume job'
                        : 'Hanya pengendali job yang dapat resume job'
                    }
                  >
                    Resume
                  </button>
                )}
                <RemainingTimerCard job={jobMapLocal[job.id] || job} />
              </div>
            </div>
          )}
        </div>

        {job.description && (
          <p className='job-description'>{job.description}</p>
        )}

        <div
          className='job-status-row'
          style={{ marginTop: job.description ? 6 : 10 }}
        >
          <StatusPill status={job.status} />
          <span className='job-status-meta'>
            {t('job.est')} {job.estimated_minutes} {t('common.minutes')} /{' '}
            {Math.floor(Number(job.estimated_minutes || 0) / 60)}{' '}
            {t('common.hours')} {Number(job.estimated_minutes || 0) % 60}{' '}
            {t('common.minutes')} · {t('job.progress')} {job.progress_pct}%
          </span>
        </div>

        <div className='progress'>
          <span style={{ width: `${job.progress_pct}%` }} />
        </div>

        {['assigned', 'in_progress'].includes(job.status) && progressOk && (
          <div className='step-mode-toggle' role='group' aria-label='Mode step'>
            <button
              type='button'
              className={`btn btn-xs btn-mode${
                getStepMode(job.id) === 'sequential' ? ' is-active' : ''
              }`}
              disabled={busy}
              onClick={() => setStepMode(job.id, 'sequential')}
            >
              {t('job.sequential')}
            </button>
            <button
              type='button'
              className={`btn btn-xs btn-mode${
                getStepMode(job.id) === 'parallel' ? ' is-active' : ''
              }`}
              disabled={busy}
              onClick={() => setStepMode(job.id, 'parallel')}
            >
              {t('job.parallel')}
            </button>
            <span className='step-hint'>
              {getStepMode(job.id) === 'sequential'
                ? t('job.sequentialHint')
                : t('job.parallelHint')}
            </span>
          </div>
        )}

        <ul className='steps'>
          {job.steps.map((s) => {
            const parallel = getStepMode(job.id) === 'parallel';
            const selected = (selectedStepsByJob[job.id] || []).includes(s.id);
            const stpMinutes = jobStepStdMinutes(s, job);
            return (
              <li
                key={s.id}
                id={
                  s.id === activeStepId
                    ? `job-step-active-${job.id}`
                    : undefined
                }
                className={`step-row status-${s.status}`}
              >
                {job.status === 'in_progress' &&
                parallel &&
                s.status === 'pending' &&
                progressOk ? (
                  <label
                    className='step-check'
                    title='Pilih untuk start parallel'
                  >
                    <input
                      type='checkbox'
                      checked={selected}
                      disabled={busy}
                      onChange={(e) =>
                        toggleStepSelect(job.id, s.id, e.target.checked)
                      }
                    />
                  </label>
                ) : (
                  <span className={`mark ${s.status}`} />
                )}
                <span className='step-main'>
                  <span className='step-name-row'>
                    <span className='step-name'>
                      {s.order}. {s.name}
                      {s.status === 'in_progress' ? ' (aktif)' : ''}
                      {!customerView && stpMinutes > 0 && (
                        <span className='step-stp' title='STP / Std Hours'>
                          {' '}
                          · {t('job.stpStdHours')}: {formatStdLabel(stpMinutes)}
                        </span>
                      )}
                    </span>
                    {!customerView && (
                      <>
                        <button
                          type='button'
                          className={`step-note-btn${
                            stepHasNote(s) ? ' has-note' : ''
                          }`}
                          disabled={busy}
                          onClick={() => {
                            setStepNoteDraft('');
                            setStepNoteEditingId('');
                            setStepNotePdfDraft(null);
                            setStepNotePdfRemove(false);
                            setModal({ type: 'step-note', job, step: s });
                          }}
                          title={
                            stepHasNote(s)
                              ? t('job.stepNoteEdit')
                              : t('job.stepNote')
                          }
                          aria-label={t('job.stepNote')}
                        >
                          <svg
                            width='16'
                            height='16'
                            viewBox='0 0 24 24'
                            fill='none'
                            stroke='currentColor'
                            strokeWidth='2'
                            strokeLinecap='round'
                            strokeLinejoin='round'
                            aria-hidden='true'
                          >
                            <path d='M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' />
                            <path d='M14 2v6h6' />
                            <path d='M8 13h8' />
                            <path d='M8 17h5' />
                          </svg>
                        </button>
                        <button
                          type='button'
                          className={`step-photo-btn${
                            stepHasPhoto(s) || stepPhotoDisplayUrl(s)
                              ? ' has-photo'
                              : ''
                          }`}
                          disabled={busy}
                          onClick={() => {
                            setStepPhotoDrafts([]);
                            setStepPhotoRemoveIds([]);
                            setModal({ type: 'step-photo', job, step: s });
                          }}
                          title={
                            stepHasPhoto(s)
                              ? t('job.stepPhotoEdit')
                              : t('job.stepPhoto')
                          }
                          aria-label={t('job.stepPhoto')}
                        >
                          {stepPhotoDisplayUrl(s) || firstStepThumbUrl(s) ? (
                            <>
                              <img
                                src={
                                  stepPhotoDisplayUrl(s) || firstStepThumbUrl(s)
                                }
                                alt=''
                                loading='lazy'
                                decoding='async'
                              />
                              {stepPhotoCount(s) > 1 ? (
                                <span className='step-photo-count'>
                                  {stepPhotoCount(s)}
                                </span>
                              ) : null}
                            </>
                          ) : (
                            <svg
                              width='16'
                              height='16'
                              viewBox='0 0 24 24'
                              fill='none'
                              stroke='currentColor'
                              strokeWidth='2'
                              strokeLinecap='round'
                              strokeLinejoin='round'
                              aria-hidden='true'
                            >
                              <path d='M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z' />
                              <circle cx='12' cy='13' r='4' />
                            </svg>
                          )}
                        </button>
                        {s.status === 'in_progress' &&
                          (job.status === 'in_progress' ||
                            job.status === 'paused') && (
                            <button
                              type='button'
                              className={`step-pause-btn${
                                job.status === 'paused' ? ' is-paused' : ''
                              }`}
                              disabled={busy || !progressOk}
                              onClick={() =>
                                setModal({
                                  type:
                                    job.status === 'paused'
                                      ? 'resume-job'
                                      : 'pause-job',
                                  job,
                                })
                              }
                              title={
                                !progressOk
                                  ? job.status === 'paused'
                                    ? 'Hanya pengendali job yang dapat resume job'
                                    : 'Hanya pengendali job yang dapat pause job'
                                  : job.status === 'paused'
                                  ? t('job.resume')
                                  : t('job.pause')
                              }
                              aria-label={
                                job.status === 'paused'
                                  ? t('job.resume')
                                  : t('job.pause')
                              }
                            >
                              {job.status === 'paused' ? (
                                <svg
                                  width='16'
                                  height='16'
                                  viewBox='0 0 24 24'
                                  fill='currentColor'
                                  aria-hidden='true'
                                >
                                  <path d='M8 5v14l11-7z' />
                                </svg>
                              ) : (
                                <svg
                                  width='16'
                                  height='16'
                                  viewBox='0 0 24 24'
                                  fill='currentColor'
                                  aria-hidden='true'
                                >
                                  <path d='M6 5h4v14H6zm8 0h4v14h-4z' />
                                </svg>
                              )}
                            </button>
                          )}
                      </>
                    )}
                    {customerView &&
                      (stepPhotoDisplayUrl(s) || firstStepThumbUrl(s)) && (
                        <span
                          className='step-photo-btn has-photo'
                          aria-hidden='true'
                        >
                          <img
                            src={stepPhotoDisplayUrl(s) || firstStepThumbUrl(s)}
                            alt=''
                            loading='lazy'
                            decoding='async'
                          />
                          {stepPhotoCount(s) > 1 ? (
                            <span className='step-photo-count'>
                              {stepPhotoCount(s)}
                            </span>
                          ) : null}
                        </span>
                      )}
                  </span>
                  {(() => {
                    const techLabel = stepTechnicianNames(s, job);
                    if (!job.technicians?.length && !techLabel) return null;
                    return (
                      <button
                        type='button'
                        className={`step-techs${
                          progressOk ? '' : ' is-static'
                        }`}
                        disabled={busy || !progressOk}
                        onClick={() => {
                          if (!progressOk) return;
                          initStepTechnicianIds(job, s);
                          setModal({ type: 'step-technicians', job, step: s });
                        }}
                        title={
                          progressOk
                            ? t('job.stepTechniciansEdit')
                            : t('job.stepTechnicians')
                        }
                      >
                        <MetaIcon>👷</MetaIcon>
                        {t('job.technician')}: {techLabel || '—'}
                      </button>
                    );
                  })()}
                  <button
                    type='button'
                    className='step-note-text'
                    disabled={busy}
                    onClick={() => {
                      setStepNoteDraft('');
                      setStepNoteEditingId('');
                      setStepNotePdfDraft(null);
                      setStepNotePdfRemove(false);
                      setModal({ type: 'step-note', job, step: s });
                    }}
                    title={t('job.stepNoteEdit')}
                  >
                    <span className='step-note-head'>
                      <MetaIcon>📝</MetaIcon>
                      {t('job.stepNote')}
                    </span>
                    {renderStepNoteThread(s, { job })}
                  </button>
                </span>
                <span className='step-meta'>
                  <StepDuration
                    step={s}
                    stdMinutes={stpMinutes}
                    running={
                      job.status === 'in_progress' && s.status === 'in_progress'
                    }
                  />
                  {job.status === 'in_progress' &&
                    s.status === 'in_progress' &&
                    canCompleteForStep(job, s) && (
                      <span className='step-actions'>
                        <button
                          className='btn btn-xs btn-step btn-primary'
                          disabled={busy}
                          onClick={() => {
                            initStepTechnicianIds(job, s);
                            setStepPhotoDrafts([]);
                            setStepPhotoRemoveIds([]);
                            setStepNoteDraft('');
                            setStepNoteEditingId('');
                            setModal({ type: 'complete-step', job, step: s });
                          }}
                          title='Selesaikan step ini'
                        >
                          Selesai
                        </button>
                      </span>
                    )}
                </span>
              </li>
            );
          })}
        </ul>

        {!customerView && (
          <div className='actions'>
            <button
              type='button'
              className='btn'
              disabled={busy}
              onClick={() => setModal({ type: 'print-pdf', job })}
              title='Unduh PDF job (teknisi, steps, handover, peminjaman part)'
            >
              {t('job.printPdf')}
            </button>
            {job.status === 'assigned' && (
              <button
                className='btn btn-primary'
                disabled={busy || !progressOk}
                onClick={() => setModal({ type: 'start-job', job })}
                title={
                  progressOk
                    ? 'Start job'
                    : 'Hanya pengendali job yang dapat start job'
                }
              >
                Start job
              </button>
            )}
            {!customerView && job.status === 'in_progress' && (
              <div className='actions-spread'>
                {getStepMode(job.id) === 'parallel' ? (
                  <div className='step-batch'>
                    <button
                      className='btn btn-primary'
                      disabled={
                        busy ||
                        !progressOk ||
                        !(selectedStepsByJob[job.id] || []).length
                      }
                      onClick={() => {
                        const ids = selectedStepsByJob[job.id] || [];
                        const steps = job.steps.filter((s) =>
                          ids.includes(s.id)
                        );
                        if (!steps.length) return;
                        setModal({ type: 'start-steps', job, steps });
                      }}
                      title='Start semua step yang dicentang sekaligus'
                    >
                      Start terpilih (
                      {(selectedStepsByJob[job.id] || []).length})
                    </button>
                  </div>
                ) : (
                  <div className='step-batch'>
                    {!(job.current_steps?.length || job.current_step) &&
                      job.steps.some((s) => s.status === 'pending') && (
                        <button
                          className='btn'
                          disabled={busy || !progressOk}
                          onClick={() => {
                            const next = job.steps.find(
                              (s) => s.status === 'pending'
                            );
                            if (!next) return;
                            setModal({
                              type: 'start-next-step',
                              job,
                              step: next,
                            });
                          }}
                        >
                          Lanjut step berikutnya
                        </button>
                      )}
                  </div>
                )}
                <button
                  className='btn btn-primary'
                  disabled={busy || !progressOk}
                  onClick={() => setModal({ type: 'complete-job', job })}
                  title={
                    progressOk
                      ? 'Complete job'
                      : 'Hanya pengendali job yang dapat complete job'
                  }
                >
                  Complete job
                </button>
              </div>
            )}
            {!customerView && job.status === 'paused' && (
              <button
                className='btn btn-primary'
                disabled={busy || !progressOk}
                onClick={() => setModal({ type: 'complete-job', job })}
                title={
                  progressOk
                    ? 'Complete job'
                    : 'Hanya pengendali job yang dapat complete job'
                }
              >
                Complete job
              </button>
            )}
            {!customerView &&
              (job.status === 'done' || job.status === 'cancelled') &&
              canJobReopen && (
                <button
                  className='btn'
                  disabled={busy}
                  onClick={() => setModal({ type: 'reopen-job', job })}
                  title='Buka kembali dari archive (Superuser)'
                >
                  Buka kembali
                </button>
              )}
          </div>
        )}

        {['in_progress', 'paused', 'done'].includes(job.status) && (
          <div
            id={`job-handover-${job.id}`}
            className={`handover-panel${
              isNotePanelBusy(job.id, 'handover') ? ' is-busy' : ''
            }`}
          >
            {isNotePanelBusy(job.id, 'handover') && notePanelBusy && (
              <BusyOverlay label={notePanelBusyLabel(notePanelBusy.action)} />
            )}
            <div className='handover-head'>
              <h4>
                Catatan handover{' '}
                <span className='handover-count'>
                  ({getHandoverLocal(job).length})
                </span>
              </h4>
              <div className='handover-head-actions'>
                {getHandoverLocal(job).length > 0 ? (
                  <JobHandoverColumnSettings />
                ) : null}
                {handoverOk ? (
                  <>
                    <button
                      type='button'
                      className='btn btn-primary'
                      disabled={busy}
                      onClick={() => openHandoverFormCreate(job)}
                    >
                      + Tambah
                    </button>
                    <button
                      type='button'
                      className='btn'
                      disabled={busy}
                      onClick={() => openHandoverFormExport({ job })}
                    >
                      {t('job.handoverFormExport')}
                    </button>
                    {notesDeleteOk ? (
                      <label className='handover-mode'>
                        <span>Aksi</span>
                        <select
                          className='handover-select'
                          value={
                            getHandoverMode(job.id) === 'hapus'
                              ? 'hapus'
                              : 'ubah'
                          }
                          disabled={busy}
                          onChange={(e) =>
                            setHandoverMode(
                              job.id,
                              e.target.value === 'hapus' ? 'hapus' : 'ubah'
                            )
                          }
                        >
                          <option value='ubah'>Ubah</option>
                          <option value='hapus'>Hapus</option>
                        </select>
                      </label>
                    ) : null}
                  </>
                ) : (
                  <span className='step-hint'>Hanya lihat</span>
                )}
              </div>
            </div>
            {handoverOk && (
              <p className='handover-wa-hint'>
                <svg
                  width='14'
                  height='14'
                  viewBox='0 0 24 24'
                  fill='none'
                  stroke='currentColor'
                  strokeWidth='2'
                  strokeLinecap='round'
                  strokeLinejoin='round'
                  aria-hidden='true'
                >
                  <path d='M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8z' />
                </svg>
                <span>{t('job.handoverWaHint')}</span>
              </p>
            )}
            {getHandoverLocal(job).length === 0 ? (
              <p className='step-hint' style={{ margin: '8px 0 0' }}>
                {t('job.handoverEmptyHint')}
              </p>
            ) : null}
            {notesDeleteOk &&
              getHandoverLocal(job).length > 0 &&
              getHandoverMode(job.id) === 'hapus' && (
                <div className='handover-actions'>
                  <span className='step-hint'>
                    Pilih Hapus pada baris yang ingin dihapus
                  </span>
                </div>
              )}
            {handoverOk &&
              getHandoverLocal(job).length > 0 &&
              getHandoverMode(job.id) !== 'hapus' && (
                <div className='handover-actions'>
                  <span className='step-hint'>{t('job.handoverEditHint')}</span>
                </div>
              )}
            {getHandoverLocal(job).length > 0 && (
              <JobHandoverNotesTable
                job={job}
                rows={getHandoverLocal(job)}
                boardTechnicians={data?.technicians || []}
                shiftLabelByUserId={handoverShiftLabelByUserId}
                busy={busy}
                actionMode={
                  notesDeleteOk && getHandoverMode(job.id) === 'hapus'
                    ? 'delete'
                    : handoverOk && getHandoverMode(job.id) !== 'hapus'
                    ? 'edit'
                    : 'none'
                }
                onEdit={(h) => openHandoverFormEdit(job, h)}
                onDelete={(h) =>
                  setModal({
                    type: 'handover-delete',
                    job,
                    handoverKey: h.key,
                    handoverId: h.id,
                    order: h.order,
                    title: h.title || h.shift_date || `#${h.order}`,
                  })
                }
              />
            )}
          </div>
        )}

        {['in_progress', 'paused', 'done'].includes(job.status) && (
          <div
            className={`handover-panel part-loan-panel${
              isNotePanelBusy(job.id, 'part-loan') ? ' is-busy' : ''
            }`}
          >
            {isNotePanelBusy(job.id, 'part-loan') && notePanelBusy && (
              <BusyOverlay label={notePanelBusyLabel(notePanelBusy.action)} />
            )}
            <div className='handover-head'>
              <h4>
                Catatan peminjaman part{' '}
                <span className='handover-count'>
                  ({getPartLoanLocal(job).length})
                </span>
              </h4>
              {handoverOk &&
              getPartLoanLocal(job).length === 0 &&
              !partLoanComposeByJob[job.id] ? (
                <button
                  type='button'
                  className='btn btn-primary'
                  disabled={busy}
                  onClick={() => {
                    setPartLoanMode(job.id, 'tambah');
                    setPartLoanComposeByJob((prev) => ({
                      ...prev,
                      [job.id]: true,
                    }));
                  }}
                >
                  + Tambah
                </button>
              ) : handoverOk ? (
                <label className='handover-mode'>
                  <span>Aksi</span>
                  <select
                    className='handover-select'
                    value={
                      getPartLoanMode(job.id) === 'hapus' && !notesDeleteOk
                        ? 'ubah'
                        : getPartLoanMode(job.id)
                    }
                    disabled={busy}
                    onChange={(e) =>
                      setPartLoanMode(
                        job.id,
                        e.target.value as 'tambah' | 'ubah' | 'hapus'
                      )
                    }
                  >
                    <option value='tambah'>Tambah</option>
                    <option value='ubah'>Ubah</option>
                    {notesDeleteOk ? (
                      <option value='hapus'>Hapus</option>
                    ) : null}
                  </select>
                </label>
              ) : (
                <span className='step-hint'>Hanya lihat</span>
              )}
            </div>
            {handoverOk &&
              getPartLoanMode(job.id) === 'tambah' &&
              (getPartLoanLocal(job).length > 0 ||
                partLoanComposeByJob[job.id]) && (
                <div className='handover-add'>
                  <input
                    className='handover-input'
                    placeholder='Part yang dipinjam'
                    value={getPartLoanDraft(job.id).part_name}
                    disabled={busy}
                    onChange={(e) =>
                      setPartLoanDraftByJob((prev) => ({
                        ...prev,
                        [job.id]: {
                          ...getPartLoanDraft(job.id),
                          part_name: e.target.value,
                        },
                      }))
                    }
                  />
                  <input
                    className='handover-input'
                    placeholder='Note'
                    value={getPartLoanDraft(job.id).note}
                    disabled={busy}
                    onChange={(e) =>
                      setPartLoanDraftByJob((prev) => ({
                        ...prev,
                        [job.id]: {
                          ...getPartLoanDraft(job.id),
                          note: e.target.value,
                        },
                      }))
                    }
                  />
                  <div className='handover-add-actions'>
                    {getPartLoanLocal(job).length === 0 && (
                      <button
                        type='button'
                        className='btn'
                        disabled={busy}
                        onClick={() => {
                          setPartLoanComposeByJob((prev) => {
                            const next = { ...prev };
                            delete next[job.id];
                            return next;
                          });
                          setPartLoanDraftByJob((prev) => {
                            const next = { ...prev };
                            delete next[job.id];
                            return next;
                          });
                        }}
                      >
                        Batal
                      </button>
                    )}
                    <button
                      type='button'
                      className='btn btn-primary'
                      disabled={
                        busy || !getPartLoanDraft(job.id).part_name.trim()
                      }
                      onClick={() => addPartLoan(job)}
                    >
                      <BusyLabel
                        busy={isNotePanelBusy(job.id, 'part-loan', 'add')}
                        idle='+ Tambah'
                        pending='Menambah...'
                      />
                    </button>
                  </div>
                </div>
              )}
            {handoverOk &&
              getPartLoanLocal(job).length > 0 &&
              getPartLoanMode(job.id) === 'ubah' && (
                <div className='handover-actions'>
                  <span className='step-hint'>
                    Edit baris di tabel, lalu Save
                  </span>
                  <button
                    type='button'
                    className='btn btn-primary'
                    disabled={busy || !isPartLoanDirty(job)}
                    onClick={() => savePartLoans(job)}
                  >
                    <BusyLabel
                      busy={isNotePanelBusy(job.id, 'part-loan', 'save')}
                      idle='Save'
                      pending='Menyimpan...'
                    />
                  </button>
                </div>
              )}
            {notesDeleteOk &&
              getPartLoanLocal(job).length > 0 &&
              getPartLoanMode(job.id) === 'hapus' && (
                <div className='handover-actions'>
                  <span className='step-hint'>
                    Pilih Hapus pada baris yang ingin dihapus
                  </span>
                </div>
              )}
            {getPartLoanLocal(job).length > 0 && (
              <div className='handover-table-wrap'>
                <table className='handover-table'>
                  <thead>
                    <tr>
                      <th className='col-no'>NO</th>
                      <th>Part yang dipinjam</th>
                      <th className='col-done'>Status</th>
                      <th>Note</th>
                      {notesDeleteOk && getPartLoanMode(job.id) === 'hapus' && (
                        <th className='col-act' />
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {getPartLoanLocal(job).map((p) => {
                      const canEdit =
                        handoverOk && getPartLoanMode(job.id) === 'ubah';
                      return (
                        <tr
                          key={p.key}
                          className={p.status === 'closed' ? 'is-done' : ''}
                        >
                          <td className='col-no' data-label='NO'>
                            {p.order}
                          </td>
                          <td data-label='Part yang dipinjam'>
                            {canEdit ? (
                              <input
                                className='handover-input'
                                value={p.part_name}
                                disabled={busy}
                                onChange={(e) =>
                                  setPartLoanLocal(job, (rows) =>
                                    rows.map((r) =>
                                      r.key === p.key
                                        ? { ...r, part_name: e.target.value }
                                        : r
                                    )
                                  )
                                }
                              />
                            ) : (
                              p.part_name
                            )}
                          </td>
                          <td className='col-done' data-label='Status'>
                            {canEdit ? (
                              <select
                                className='handover-select'
                                value={p.status}
                                disabled={busy}
                                onChange={(e) =>
                                  setPartLoanLocal(job, (rows) =>
                                    rows.map((r) =>
                                      r.key === p.key
                                        ? {
                                            ...r,
                                            status: e.target
                                              .value as PartLoanStatus,
                                          }
                                        : r
                                    )
                                  )
                                }
                              >
                                <option value='open'>open</option>
                                <option value='closed'>closed</option>
                              </select>
                            ) : (
                              p.status
                            )}
                          </td>
                          <td data-label='Note'>
                            {canEdit ? (
                              <input
                                className='handover-input'
                                placeholder='Note'
                                value={p.note}
                                disabled={busy}
                                onChange={(e) =>
                                  setPartLoanLocal(job, (rows) =>
                                    rows.map((r) =>
                                      r.key === p.key
                                        ? { ...r, note: e.target.value }
                                        : r
                                    )
                                  )
                                }
                              />
                            ) : (
                              p.note || '—'
                            )}
                          </td>
                          {notesDeleteOk &&
                            getPartLoanMode(job.id) === 'hapus' && (
                              <td className='col-act' data-label='Aksi'>
                                <button
                                  type='button'
                                  className='btn btn-sm btn-danger'
                                  disabled={busy}
                                  aria-label='Hapus'
                                  onClick={() =>
                                    setModal({
                                      type: 'part-loan-delete',
                                      job,
                                      loanKey: p.key,
                                      loanId: p.id,
                                      order: p.order,
                                      part_name: p.part_name,
                                    })
                                  }
                                >
                                  <TrashIcon />
                                  <span className='btn-label'>Hapus</span>
                                </button>
                              </td>
                            )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </article>
    );
  }

  if (!isLoggedIn && !jobDeepLink.locationReady) {
    return (
      <main className='app'>
        <div className='page-loading' role='status' aria-live='polite'>
          <span className='spinner' aria-hidden='true' />
        </div>
      </main>
    );
  }

  if (jobDeepLink.customerView && jobDeepLink.jobId) {
    const customerJob = jobMap[jobDeepLink.jobId] || jobDeepLink.job || null;
    return (
      <>
        <main className='app app--customer-view'>
          {(error || (dashboardError && !customerJob && jobDeepLink.ready)) && (
            <div className='error'>
              {error ||
                (dashboardError instanceof Error
                  ? dashboardError.message
                  : 'Gagal load data')}
            </div>
          )}
          {!jobDeepLink.ready ? (
            <p
              className='empty-state'
              style={{ padding: '24px 0', color: 'var(--muted)' }}
            >
              {t('loading.dashboard')}
            </p>
          ) : jobDeepLink.missing || !customerJob ? (
            <p
              className='empty-state'
              style={{ padding: '24px 0', color: 'var(--muted)' }}
            >
              {t('job.deepLinkMissing')}
            </p>
          ) : (
            <>
              <header className='customer-view-bar'>
                <div>
                  <div className='brand-lockup' aria-hidden='true'>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      className='brand-mark'
                      src='/trakindo-cat.svg'
                      width={115}
                      height={29}
                      alt=''
                    />
                    <span className='brand-divider' aria-hidden='true' />
                    <span className='brand-text'>
                      <span className='brand'>{t('app.title')}</span>
                      <span className='brand-tagline'>
                        {t('brand.tagline')}
                      </span>
                    </span>
                  </div>
                  <p className='customer-view-hint'>
                    {t('job.customerViewHint')}
                  </p>
                </div>
                <button
                  type='button'
                  className='btn btn-primary'
                  disabled={busy}
                  onClick={() =>
                    setModal({ type: 'print-pdf', job: customerJob })
                  }
                  title='Unduh PDF job (teknisi, steps, handover, peminjaman part)'
                >
                  {t('job.printPdf')}
                </button>
              </header>
              <section className='panel panel--customer-job'>
                {renderJob(customerJob)}
              </section>
            </>
          )}
        </main>
        {modal?.type === 'print-pdf' && (
          <div className='modal-backdrop' onClick={closeModal}>
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              <h3>{t('job.printPdf')}</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.job.title} — {modal.job.unit}
              </p>
              <p style={{ margin: '0 0 16px' }}>{t('job.printPdfConfirm')}</p>
              <div className='actions'>
                <button className='btn' onClick={closeModal} disabled={busy}>
                  {t('job.cancelAction')}
                </button>
                <button
                  className='btn btn-primary'
                  disabled={busy}
                  onClick={() => void printJobPdf(modal.job)}
                >
                  {t('job.printPdfYes')}
                </button>
              </div>
            </div>
          </div>
        )}
        {modal?.type === 'process-alert' && (
          <div
            className='modal-backdrop'
            onClick={
              modal.phase === 'loading' ? undefined : dismissProcessAlert
            }
          >
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              <h3>{modal.title}</h3>
              {modal.phase === 'loading' ? (
                <div
                  className='process-alert-loading'
                  role='status'
                  aria-live='polite'
                >
                  <span className='spinner' aria-hidden='true' />
                  <p
                    style={{
                      margin: 0,
                      whiteSpace: 'pre-line',
                      textAlign: 'center',
                    }}
                  >
                    {modal.message}
                  </p>
                  <span className='step-hint'>Mohon tunggu...</span>
                </div>
              ) : (
                <>
                  <p
                    style={{
                      margin: '0 0 16px',
                      whiteSpace: 'pre-line',
                      color:
                        modal.phase === 'error' ? 'var(--red)' : 'var(--green)',
                    }}
                  >
                    {modal.message}
                  </p>
                  <div className='actions'>
                    <button
                      type='button'
                      className='btn btn-primary'
                      onClick={dismissProcessAlert}
                    >
                      OK
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </>
    );
  }

  if (guestMustSignIn) {
    return (
      <main className='app'>
        <div className='page-loading' role='status' aria-live='polite'>
          <span className='spinner' aria-hidden='true' />
        </div>
      </main>
    );
  }

  return (
    <>
      <BoardTopbar
        busy={busy || refreshShimmer}
        loggingOut={loggingOut}
        theme={theme}
        isLoggedIn={isLoggedIn}
        sessionPending={sessionPending}
        refreshShimmer={refreshShimmer}
        sessionShimmerWithAlerts={sessionShimmerWithAlerts}
        showNavAlerts={showNavAlerts}
        userLevel={userLevel}
        displayName={displayName}
        avatarUrl={avatarUrl}
        canUnitRead={canUnitRead}
        canCustomerRead={canCustomerRead}
        canShiftRead={canShiftRead}
        canPriorityRead={canPriorityRead}
        canTemplateRead={canTemplateRead}
        modalOpen={modal != null}
        activeNav={activeNavForModal(modal)}
        onRefresh={refreshDashboard}
        onToggleTheme={toggleTheme}
        onSettings={() => setModal({ type: 'settings' })}
        onTechnicians={() => {
          setTechImportMsg('');
          setModal({ type: 'techs' });
        }}
        onUsersMaster={openUsersMaster}
        onUnitsMaster={() => setModal({ type: 'units' })}
        onCustomersMaster={() => setModal({ type: 'customers' })}
        onShiftsMaster={() => setModal({ type: 'shifts' })}
        onPrioritiesMaster={() => setModal({ type: 'priorities' })}
        onTemplatesMaster={openTemplatesMaster}
        onAttendance={() => setModal({ type: 'attendance' })}
        onExportExcel={openExportJobsModal}
        onHandoverForm={openHandoversMaster}
        onJobBackups={() => void openJobBackupsModal()}
        onEditProfile={() => void openEditProfile()}
        onChangePassword={openChangePassword}
        onLogout={openLogoutConfirm}
        onLogin={handleAuthClick}
        onOpenJob={(jobId, kind) => {
          jobDeepLink.open(jobId, {
            focus: kind === 'handover' ? 'handover' : '',
          });
        }}
      />

      <main className='app'>
        {loggingOut && (
          <div className='page-loading' role='status' aria-live='polite'>
            <span className='spinner' aria-hidden='true' />
            <span>{t('logout.leaving')}</span>
          </div>
        )}

        {(error || (dashboardError && !data)) && (
          <div className='error'>
            {error ||
              (dashboardError instanceof Error
                ? dashboardError.message
                : 'Gagal load data')}
          </div>
        )}

        {refreshShimmer || !data ? (
          refreshShimmer ||
          (!dashLoadGaveUp &&
            !snapDash &&
            (!clientReady ||
              dashboardFetching ||
              (persistRestoring && !restoreGaveUp))) ? (
            <DashboardShimmer label={t('loading.dashboard')} />
          ) : (
            <p
              className='empty-state'
              style={{ padding: '24px 0', color: 'var(--muted)' }}
            >
              {t('offline.noLocalData')}
            </p>
          )
        ) : (
          <>
            <div className='summary-wrap ds-grid'>
              <section className='summary-group ds-span-board-start'>
                <h3 className='summary-title'>{t('summary.technicians')}</h3>
                <div className='summary'>
                  <div className='stat stat--available'>
                    <span className='stat-icon' aria-hidden='true'>
                      <StatIcon kind='available' />
                    </span>
                    <div className='stat-body'>
                      <div className='label' title={t('summary.available')}>
                        {t('summary.available')}
                      </div>
                      <div className='value'>{data.summary.available}</div>
                    </div>
                  </div>
                  <div className='stat stat--busy'>
                    <span className='stat-icon' aria-hidden='true'>
                      <StatIcon kind='busy' />
                    </span>
                    <div className='stat-body'>
                      <div className='label' title={t('summary.busy')}>
                        {t('summary.busy')}
                      </div>
                      <div className='value'>{data.summary.busy}</div>
                    </div>
                  </div>
                  <div className='stat stat--offline'>
                    <span className='stat-icon' aria-hidden='true'>
                      <StatIcon kind='offline' />
                    </span>
                    <div className='stat-body'>
                      <div className='label' title={t('summary.offline')}>
                        {t('summary.offline')}
                      </div>
                      <div className='value'>{data.summary.offline}</div>
                    </div>
                  </div>
                </div>
              </section>
              <section className='summary-group ds-span-board-end'>
                <h3 className='summary-title'>{t('summary.jobs')}</h3>
                <div className='summary'>
                  <div className='stat stat--active'>
                    <span className='stat-icon' aria-hidden='true'>
                      <StatIcon kind='active' />
                    </span>
                    <div className='stat-body'>
                      <div className='label' title={t('summary.activeJobs')}>
                        {t('summary.activeJobs')}
                      </div>
                      <div className='value'>{data.summary.active_jobs}</div>
                    </div>
                  </div>
                  <div className='stat stat--queue'>
                    <span className='stat-icon' aria-hidden='true'>
                      <StatIcon kind='queue' />
                    </span>
                    <div className='stat-body'>
                      <div className='label' title={t('summary.queue')}>
                        {t('summary.queue')}
                      </div>
                      <div className='value'>{data.summary.queued_jobs}</div>
                    </div>
                  </div>
                  <div className='stat stat--done'>
                    <span className='stat-icon' aria-hidden='true'>
                      <StatIcon kind='done' />
                    </span>
                    <div className='stat-body'>
                      <div className='label' title={t('summary.completed')}>
                        {t('summary.completed')}
                      </div>
                      <div className='value'>{data.summary.completed_jobs}</div>
                    </div>
                  </div>
                </div>
              </section>
            </div>

            <div
              className={`grid ds-grid${
                hideTechPanel || hideJobPanel ? ' grid--single' : ''
              }`}
            >
              {hideTechPanel ? (
                <section className='panel panel--collapsed ds-span-board-start'>
                  <div className='panel-vis-bar'>
                    <span className='panel-vis-label'>
                      {t('panel.techHidden')}
                    </span>
                    <button
                      type='button'
                      className='btn btn-icon panel-vis-btn'
                      onClick={toggleHideTechPanel}
                      aria-label={t('panel.showTech')}
                      title={t('panel.show')}
                    >
                      <PanelToggleIcon collapsed />
                    </button>
                  </div>
                </section>
              ) : (
                <section className='panel ds-span-board-start'>
                  <div className='panel-vis-bar'>
                    <label className='panel-filter'>
                      <span className='panel-vis-label'>
                        {t('panel.filter')}
                      </span>
                      <select
                        value={techStatusFilter}
                        onChange={(e) =>
                          setTechStatusFilter(
                            e.target.value as TechStatusFilter
                          )
                        }
                        aria-label={t('panel.filterTechStatus')}
                      >
                        <option value='all'>{t('panel.all')}</option>
                        <option value='available'>available</option>
                        <option value='busy'>busy</option>
                        <option value='offline'>offline</option>
                      </select>
                    </label>
                    <button
                      type='button'
                      className='btn btn-icon panel-vis-btn'
                      onClick={toggleHideTechPanel}
                      aria-label={t('panel.hideTech')}
                      title={t('panel.hide')}
                    >
                      <PanelToggleIcon collapsed={false} />
                    </button>
                  </div>
                  <div className='panel-head'>
                    <h2>Teknisi</h2>
                    <div className='panel-search-row'>
                      <div className='search-pair'>
                        <input
                          className='panel-search'
                          type='search'
                          value={techDraft}
                          onChange={(e) => {
                            const v = e.target.value;
                            setTechDraft(v);
                            if (!v.trim()) clearTechSearch();
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              applyTechSearch();
                            }
                          }}
                          placeholder='Cari nama atau SN...'
                          aria-label='Cari teknisi'
                        />
                        <button
                          type='button'
                          className='btn'
                          aria-label='Cari'
                          onClick={applyTechSearch}
                        >
                          <SearchIcon />
                        </button>
                      </div>
                      {techQuery && (
                        <button
                          type='button'
                          className='btn'
                          onClick={clearTechSearch}
                        >
                          Reset
                        </button>
                      )}
                    </div>
                  </div>
                  <div
                    className={`tech-cols${
                      techStatusFilter !== 'all' ? ' tech-cols--single' : ''
                    }`}
                  >
                    {(techStatusFilter === 'all'
                      ? (['available', 'busy', 'offline'] as TechnicianStatus[])
                      : [techStatusFilter]
                    ).map((status) => {
                      const query = techQueries[status];
                      const pageItems = query.data?.items || [];
                      const total = query.data?.total ?? 0;
                      const totalPages = query.data?.totalPages ?? 1;
                      const page = Math.min(techPage[status], totalPages);
                      return (
                        <div className='tech-col' key={status}>
                          <h3>
                            {status} ({total})
                          </h3>
                          {query.isLoading && pageItems.length === 0 && (
                            <div className='meta'>Memuat...</div>
                          )}
                          {pageItems.map((tech) => (
                            <TechnicianCard
                              key={tech.id}
                              tech={tech}
                              busy={busy}
                              canSetTechPresence={canSetTechPresence}
                              onStatus={openTechStatusModal}
                            />
                          ))}
                          {!query.isLoading && pageItems.length === 0 && (
                            <div className='meta'>
                              {techQuery ? 'Tidak cocok' : 'Tidak ada'}
                            </div>
                          )}
                          {totalPages > 1 && (
                            <Pager
                              page={page}
                              totalPages={totalPages}
                              compact
                              onChange={(next) =>
                                setTechPage((p) => ({ ...p, [status]: next }))
                              }
                            />
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              {hideJobPanel ? (
                <section className='panel panel--collapsed ds-span-board-end'>
                  <div className='panel-vis-bar'>
                    <span className='panel-vis-label'>
                      {t('panel.jobHidden')}
                    </span>
                    <div className='panel-vis-actions'>
                      <button
                        type='button'
                        className='btn btn-primary btn-icon panel-new-job'
                        disabled={!canJobCreate}
                        onClick={() => openCreate()}
                        aria-label={t('nav.newJob')}
                        title={t('nav.newJob')}
                      >
                        <NewJobPlusIcon />
                      </button>
                      <button
                        type='button'
                        className='btn btn-icon panel-vis-btn'
                        onClick={toggleHideJobPanel}
                        aria-label={t('panel.showJob')}
                        title={t('panel.show')}
                      >
                        <PanelToggleIcon collapsed />
                      </button>
                    </div>
                  </div>
                </section>
              ) : (
                <section className='panel ds-span-board-end'>
                  <div className='panel-vis-bar'>
                    <div className='panel-vis-filters'>
                      <label className='panel-filter'>
                        <span className='panel-vis-label'>
                          {t('panel.filter')}
                        </span>
                        <select
                          value={jobSectionFilter}
                          onChange={(e) =>
                            setJobSectionFilter(
                              e.target.value as JobSectionFilter
                            )
                          }
                          aria-label={t('panel.filterJobSection')}
                        >
                          <option value='all'>All</option>
                          <option value='active'>
                            {t('job.section.active')}
                          </option>
                          <option value='queue'>
                            {t('job.section.queue')}
                          </option>
                          <option value='done'>{t('job.section.done')}</option>
                          <option value='cancelled'>
                            {t('job.section.cancelled')}
                          </option>
                        </select>
                      </label>
                      {(jobSectionFilter === 'all' ||
                        jobSectionFilter === 'active' ||
                        jobSectionFilter === 'queue') && (
                        <label className='panel-filter panel-filter--priority'>
                          <span className='panel-vis-label'>
                            {t('panel.filterJobPriority')}
                          </span>
                          <select
                            value={jobPriorityFilter}
                            onChange={(e) =>
                              setJobPriorityFilter(
                                e.target.value as JobPriorityFilter
                              )
                            }
                            aria-label={t('panel.filterJobPriority')}
                          >
                            <option value=''>{t('panel.priorityAll')}</option>
                            {prioritySelectOptions(jobPriorityFilter).map(
                              (p) => (
                                <option key={p.code} value={p.code}>
                                  {p.name && p.name !== p.code
                                    ? `${p.code} — ${p.name}`
                                    : p.code}
                                </option>
                              )
                            )}
                          </select>
                        </label>
                      )}
                      {isLoggedIn && userId && userLevel !== 'teknisi' && (
                        <div
                          className='panel-filter panel-filter--ownership'
                          role='group'
                          aria-label={t('panel.filterJobOwnership')}
                        >
                          <span className='panel-vis-label'>
                            {t('panel.filterJobOwnership')}
                          </span>
                          <div className='panel-ownership-options'>
                            <label className='panel-ownership-check'>
                              <input
                                type='checkbox'
                                checked={jobOwnershipMine}
                                onChange={(e) =>
                                  setJobOwnershipMine(e.target.checked)
                                }
                              />
                              {t('panel.jobOwnershipMine')}
                            </label>
                            <label className='panel-ownership-check'>
                              <input
                                type='checkbox'
                                checked={jobOwnershipDelegated}
                                onChange={(e) =>
                                  setJobOwnershipDelegated(e.target.checked)
                                }
                              />
                              {t('panel.jobOwnershipDelegated')}
                            </label>
                          </div>
                        </div>
                      )}
                    </div>
                    <button
                      type='button'
                      className='btn btn-icon panel-vis-btn'
                      onClick={toggleHideJobPanel}
                      aria-label={t('panel.hideJob')}
                      title={t('panel.hide')}
                    >
                      <PanelToggleIcon collapsed={false} />
                    </button>
                  </div>
                  {isLoggedIn ? <RemainAlertWatcher jobs={sliderJobs} /> : null}
                  <ActiveJobSlider jobs={sliderJobs} renderJob={renderJob}>
                    <div className='panel-head'>
                      <div className='panel-head-title-row'>
                        <h2>
                          {jobSectionFilter === 'active'
                            ? t('panel.activeJobsProgress')
                            : jobSectionFilter === 'queue'
                            ? t('job.section.queue')
                            : jobSectionFilter === 'done'
                            ? t('job.section.done')
                            : jobSectionFilter === 'cancelled'
                            ? t('job.section.cancelled')
                            : t('panel.activeJobsProgress')}
                        </h2>
                        {(jobSectionFilter === 'all' ||
                          jobSectionFilter === 'active') && (
                          <ActiveJobSliderToggle />
                        )}
                      </div>
                      {jobDeepLink.jobId && (
                        <div className='job-deep-link-banner'>
                          <span>
                            {jobDeepLink.missing
                              ? t('job.deepLinkMissing')
                              : t('job.deepLinkHint')}
                          </span>
                          <button
                            type='button'
                            className='btn'
                            onClick={jobDeepLink.clear}
                          >
                            {t('job.deepLinkClear')}
                          </button>
                        </div>
                      )}
                      <div className='panel-search-row'>
                        <div className='search-pair'>
                          <input
                            className='panel-search'
                            type='search'
                            value={jobDraft}
                            onChange={(e) => {
                              const v = e.target.value;
                              setJobDraft(v);
                              if (!v.trim()) clearJobSearch();
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                applyJobSearch();
                              }
                            }}
                            placeholder='Cari job, unit, teknisi...'
                            aria-label='Cari job'
                          />
                          <button
                            type='button'
                            className='btn'
                            aria-label='Cari'
                            onClick={applyJobSearch}
                          >
                            <SearchIcon />
                          </button>
                        </div>
                        {jobQuery && (
                          <button
                            type='button'
                            className='btn'
                            onClick={clearJobSearch}
                          >
                            Reset
                          </button>
                        )}
                        <button
                          type='button'
                          className='btn btn-primary panel-new-job'
                          disabled={!canJobCreate}
                          onClick={() => openCreate()}
                          aria-label={t('nav.newJob')}
                          title={t('nav.newJob')}
                        >
                          <NewJobPlusIcon />
                          <span className='btn-label panel-new-job-label'>
                            {t('nav.newJob')}
                          </span>
                          <span className='btn-label panel-new-job-label-short'>
                            {t('nav.newJobShort')}
                          </span>
                        </button>
                      </div>
                    </div>
                    {(jobSectionFilter === 'all' ||
                      jobSectionFilter === 'active') && (
                      <>
                        {activeJobsQuery.isLoading &&
                          activeJobs.length === 0 && (
                            <p style={{ color: 'var(--muted)' }}>Memuat...</p>
                          )}
                        {!activeJobsQuery.isLoading &&
                          activeJobs.length === 0 && (
                            <p style={{ color: 'var(--muted)' }}>
                              {liveJobListHasFilter
                                ? t('panel.activeNoMatch')
                                : t('panel.activeEmpty')}
                            </p>
                          )}
                        {activeJobs.map(renderJob)}
                        {activeJobTotalPages > 1 && (
                          <Pager
                            page={activeJobPageSafe}
                            totalPages={activeJobTotalPages}
                            onChange={setActiveJobPage}
                          />
                        )}
                      </>
                    )}

                    {(jobSectionFilter === 'all' ||
                      jobSectionFilter === 'queue') && (
                      <>
                        {jobSectionFilter === 'all' && (
                          <h2 style={{ marginTop: 22 }}>
                            {t('job.section.queue')}
                          </h2>
                        )}
                        {queueJobsQuery.isLoading &&
                          queuedJobs.length === 0 && (
                            <p style={{ color: 'var(--muted)' }}>Memuat...</p>
                          )}
                        {!queueJobsQuery.isLoading &&
                          queuedJobs.length === 0 && (
                            <p style={{ color: 'var(--muted)' }}>
                              {liveJobListHasFilter
                                ? t('panel.queueNoMatch')
                                : t('panel.queueEmpty')}
                            </p>
                          )}
                        {queuedJobs.map(renderJob)}
                        {queueJobTotalPages > 1 && (
                          <Pager
                            page={queueJobPageSafe}
                            totalPages={queueJobTotalPages}
                            onChange={setQueueJobPage}
                          />
                        )}
                      </>
                    )}

                    {(jobSectionFilter === 'all' ||
                      jobSectionFilter === 'done') && (
                      <>
                        {jobSectionFilter === 'all' && (
                          <h2 style={{ marginTop: 22 }}>
                            {t('job.section.done')}
                          </h2>
                        )}
                        {completedJobsQuery.isLoading &&
                          completedJobs.length === 0 && (
                            <p style={{ color: 'var(--muted)' }}>Memuat...</p>
                          )}
                        {!completedJobsQuery.isLoading &&
                          completedJobs.length === 0 && (
                            <p style={{ color: 'var(--muted)' }}>
                              {jobListHasFilter
                                ? t('panel.doneNoMatch')
                                : t('panel.doneEmptyArchive')}
                            </p>
                          )}
                        {completedJobs.map(renderJob)}
                        {(completedJobTotalPages > 1 ||
                          completedJobHasNext) && (
                          <ArchivePager
                            page={completedJobPage}
                            total={completedJobTotal}
                            totalPages={completedJobTotalPages}
                            hasNext={completedJobHasNext}
                            onPrev={goCompletedArchivePrev}
                            onNext={goCompletedArchiveNext}
                          />
                        )}
                      </>
                    )}

                    {(jobSectionFilter === 'all' ||
                      jobSectionFilter === 'cancelled') && (
                      <>
                        {jobSectionFilter === 'all' && (
                          <h2 style={{ marginTop: 22 }}>
                            {t('job.section.cancelled')}
                          </h2>
                        )}
                        {cancelledJobsQuery.isLoading &&
                          historyJobs.length === 0 && (
                            <p style={{ color: 'var(--muted)' }}>Memuat...</p>
                          )}
                        {!cancelledJobsQuery.isLoading &&
                          historyJobs.length === 0 && (
                            <p style={{ color: 'var(--muted)' }}>
                              {jobListHasFilter
                                ? t('panel.cancelledNoMatch')
                                : t('panel.cancelledEmptyArchive')}
                            </p>
                          )}
                        {historyJobs.map(renderJob)}
                        {(cancelledJobTotalPages > 1 ||
                          cancelledJobHasNext) && (
                          <ArchivePager
                            page={cancelledJobPage}
                            total={cancelledJobTotal}
                            totalPages={cancelledJobTotalPages}
                            hasNext={cancelledJobHasNext}
                            onPrev={goCancelledArchivePrev}
                            onNext={goCancelledArchiveNext}
                          />
                        )}
                      </>
                    )}
                  </ActiveJobSlider>
                </section>
              )}
            </div>
          </>
        )}

        {(modal?.type === 'handovers' ||
          (handoverFormFromMaster &&
            (modal?.type === 'handover-form-export' ||
              modal?.type === 'process-alert'))) && (
          <div
            className='modal-backdrop master-backdrop'
            onClick={() => {
              if (
                modal?.type === 'handover-form-export' ||
                modal?.type === 'process-alert'
              ) {
                return;
              }
              closeModal();
            }}
          >
            <div
              className='modal master-screen'
              role='dialog'
              aria-modal='true'
              aria-labelledby='master-handovers-title'
              onClick={(e) => e.stopPropagation()}
            >
              {(busy || handoversMasterQuery.isLoading) && <BusyOverlay />}
              <div className='master-head'>
                <h3 id='master-handovers-title'>{t('master.handoverTitle')}</h3>
                <p className='master-lead'>{t('master.handoverHint')}</p>
                {error && <div className='error'>{error}</div>}
                <div
                  className='panel-search-row master-handover-toolbar'
                  style={{ justifyContent: 'stretch', flexWrap: 'wrap' }}
                >
                  <div className='search-pair'>
                    <input
                      className='panel-search'
                      style={{ maxWidth: 'none', flex: 1 }}
                      type='search'
                      value={handoversMasterQDraft}
                      disabled={busy}
                      placeholder={t('master.handoverSearch')}
                      aria-label={t('master.handoverSearch')}
                      onChange={(e) => {
                        const v = e.target.value;
                        setHandoversMasterQDraft(v);
                        if (!v.trim()) {
                          setHandoversMasterQ('');
                          setHandoversMasterPage(1);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          setHandoversMasterPage(1);
                          setHandoversMasterQ(handoversMasterQDraft.trim());
                        }
                      }}
                    />
                    <button
                      type='button'
                      className='btn'
                      disabled={busy}
                      aria-label={t('master.handoverSearch')}
                      onClick={() => {
                        setHandoversMasterPage(1);
                        setHandoversMasterQ(handoversMasterQDraft.trim());
                      }}
                    >
                      <SearchIcon />
                    </button>
                  </div>
                  <MasterHandoverColumnSettings />
                </div>
              </div>
              <div className='master-body master-body--handover-table'>
                {handoversMasterJobs.length === 0 ? (
                  <span style={{ color: 'var(--muted)' }}>
                    {t('master.handoverEmpty')}
                  </span>
                ) : (
                  <MasterHandoverTable
                    jobs={handoversMasterJobs}
                    boardTechnicians={data?.technicians || []}
                    shiftLabelByUserId={handoverShiftLabelByUserId}
                    busy={busy}
                    canNotesWriteForJob={canNotesWriteForJob}
                    onAdd={(job) =>
                      openHandoverFormCreate(job, { fromMaster: true })
                    }
                    onEdit={(job, row) =>
                      openHandoverFormEdit(job, row, { fromMaster: true })
                    }
                  />
                )}
                {handoversMasterTotalPages > 1 ? (
                  <Pager
                    page={handoversMasterPageSafe}
                    totalPages={handoversMasterTotalPages}
                    onChange={setHandoversMasterPage}
                  />
                ) : null}
              </div>
              <div className='master-foot actions'>
                <button className='btn' type='button' onClick={closeModal}>
                  <CloseIcon />
                  <span className='btn-label'>Tutup</span>
                </button>
                <span className='step-hint' style={{ margin: 0, flex: 1 }}>
                  {t('master.handoverSelected').replace(
                    '{n}',
                    String(handoversMasterSelectedIds.length)
                  )}
                </span>
                <button
                  className='btn btn-primary'
                  type='button'
                  disabled={
                    busy ||
                    !handoverFormDate ||
                    handoversMasterSelectedIds.length === 0
                  }
                  title={
                    handoversMasterSelectedIds.length === 0
                      ? t('master.handoverExportNeedSelect')
                      : undefined
                  }
                  onClick={() =>
                    openHandoverFormExport({
                      fromMaster: true,
                      jobIds: handoversMasterSelectedIds,
                    })
                  }
                >
                  <ExportIcon />
                  <span className='btn-label'>
                    {t('master.handoverExport')}
                  </span>
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'handover-form-export' && (
          <div
            className='modal-backdrop manage-dialog'
            onClick={() =>
              handoverFormFromMaster
                ? setModal({ type: 'handovers' })
                : closeModal()
            }
          >
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              <h3>{t('handoverForm.title')}</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {handoverFormExportJobIds.length === 1
                  ? t('handoverForm.hintJob')
                  : handoverFormExportJobIds.length > 1
                    ? t('handoverForm.hintJobs')
                    : t('handoverForm.hint')}
              </p>
              <div className='form'>
                <p className='step-hint' style={{ margin: '0 0 8px' }}>
                  {t('handoverForm.headerHint')}
                </p>
                <div className='handover-export-header-grid'>
                  <label>
                    {t('handoverForm.currentShift')}
                    <select
                      value={matchHandoverShiftSelectValue(
                        handoverFormShiftCode,
                        masterShifts
                      )}
                      disabled={busy || handoverFormHeaderLoading}
                      onChange={(e) => setHandoverFormShiftCode(e.target.value)}
                    >
                      {handoverShiftSelectOptionNodes(handoverFormShiftCode)}
                    </select>
                  </label>
                  <label>
                    {t('handoverForm.date')}
                    <input
                      type='date'
                      value={handoverFormDate}
                      disabled={busy || handoverFormHeaderLoading}
                      required
                      onChange={(e) => {
                        const v = e.target.value;
                        setHandoverFormDate(v);
                        void loadHandoverFormHeaderDefaults(v);
                      }}
                    />
                  </label>
                  <label>
                    {t('handoverForm.period')}
                    <input
                      type='text'
                      value={handoverFormPeriod}
                      disabled={busy || handoverFormHeaderLoading}
                      placeholder='Night / Day'
                      list='handover-form-period-options'
                      onChange={(e) => setHandoverFormPeriod(e.target.value)}
                    />
                    <datalist id='handover-form-period-options'>
                      <option value='Day' />
                      <option value='Night' />
                    </datalist>
                  </label>
                </div>
                <label>
                  {t('handoverForm.nextShift')}
                  <select
                    value={matchHandoverShiftSelectValue(
                      handoverFormNextShiftCode,
                      masterShifts
                    )}
                    disabled={busy || handoverFormHeaderLoading}
                    onChange={(e) =>
                      setHandoverFormNextShiftCode(e.target.value)
                    }
                  >
                    {handoverShiftSelectOptionNodes(handoverFormNextShiftCode)}
                  </select>
                </label>
                <div className='actions'>
                  <button
                    className='btn'
                    type='button'
                    onClick={() =>
                      handoverFormFromMaster
                        ? setModal({ type: 'handovers' })
                        : closeModal()
                    }
                  >
                    Batal
                  </button>
                  <button
                    className='btn'
                    type='button'
                    disabled={busy || !handoverFormDate}
                    onClick={() => void exportHandoverForm('xlsx')}
                  >
                    {t('handoverForm.exportExcel')}
                  </button>
                  <button
                    className='btn btn-primary'
                    type='button'
                    disabled={busy || !handoverFormDate}
                    onClick={() => void exportHandoverForm('pdf')}
                  >
                    {t('handoverForm.exportPdf')}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'handover-form' && handoverFormEditor && (
          <div className='modal-backdrop' onClick={closeHandoverFormEditor}>
            <div
              className='modal modal-wide modal-handover-form'
              onClick={(e) => e.stopPropagation()}
              role='dialog'
              aria-modal='true'
              aria-labelledby='handover-form-title'
            >
              {busy && <BusyOverlay label='Menyimpan...' />}
              <div className='modal-header'>
                <h3 id='handover-form-title'>
                  {handoverFormEditor.mode === 'create'
                    ? t('job.handoverFormCreateTitle')
                    : t('job.handoverFormEditTitle')}
                </h3>
              </div>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.job.title} — {modal.job.unit}
              </p>
              <div className='form handover-form-grid'>
                <label>
                  {t('job.shiftDate')} <span aria-hidden='true'>*</span>
                  <input
                    type='datetime-local'
                    value={toDatetimeLocalValue(
                      handoverFormEditor.draft.shift_date
                    )}
                    disabled={busy}
                    required
                    onChange={(e) =>
                      patchHandoverFormDraft({ shift_date: e.target.value })
                    }
                  />
                </label>
                <label>
                  {t('job.handoverTitle')}
                  <input
                    type='text'
                    value={handoverFormEditor.draft.title}
                    disabled={busy}
                    placeholder={t('job.handoverTitlePlaceholder')}
                    onChange={(e) =>
                      patchHandoverFormDraft({ title: e.target.value })
                    }
                  />
                </label>
                <label>
                  {t('job.handoverFrom')}
                  {renderHandoverFromField(handoverFormEditor.draft.from_name)}
                </label>
                <label>
                  {t('job.handoverTo')}
                  {renderHandoverToTrigger(
                    modal.job,
                    handoverFormEditor.draft.to_name,
                    'draft',
                    handoverFormEditor.draft.to_user_id
                  )}
                </label>
                <section className='handover-crew-group handover-crew-group--header'>
                  <p className='step-hint' style={{ margin: '0 0 6px' }}>
                    {t('job.headerFieldsHint')}
                  </p>
                  <div className='handover-export-header-grid'>
                    <label>
                      {t('job.headerShiftCode')}
                      <select
                        value={matchHandoverShiftSelectValue(
                          handoverFormEditor.draft.header_shift_code,
                          masterShifts
                        )}
                        disabled={busy}
                        onChange={(e) =>
                          patchHandoverFormDraft({
                            header_shift_code: e.target.value,
                          })
                        }
                      >
                        {handoverShiftSelectOptionNodes(
                          handoverFormEditor.draft.header_shift_code
                        )}
                      </select>
                    </label>
                    <label>
                      {t('job.headerPeriod')}
                      <input
                        type='text'
                        value={handoverFormEditor.draft.header_period}
                        disabled={busy}
                        placeholder='Night / Day'
                        list='handover-form-header-period-options'
                        onChange={(e) =>
                          patchHandoverFormDraft({
                            header_period: e.target.value,
                          })
                        }
                      />
                      <datalist id='handover-form-header-period-options'>
                        <option value='Day' />
                        <option value='Night' />
                      </datalist>
                    </label>
                    <label>
                      {t('job.headerNextShiftCode')}
                      <select
                        value={matchHandoverShiftSelectValue(
                          handoverFormEditor.draft.header_next_shift_code,
                          masterShifts
                        )}
                        disabled={busy}
                        onChange={(e) =>
                          patchHandoverFormDraft({
                            header_next_shift_code: e.target.value,
                          })
                        }
                      >
                        {handoverShiftSelectOptionNodes(
                          handoverFormEditor.draft.header_next_shift_code
                        )}
                      </select>
                    </label>
                  </div>
                </section>
                <div className='handover-report-label'>
                  <div className='handover-report-label-row'>
                    <span>
                      {t('job.progressText')} <span aria-hidden='true'>*</span>
                    </span>
                    <button
                      type='button'
                      className='btn btn-sm'
                      disabled={busy}
                      onClick={() =>
                        openHandoverPickStepsModal(modal.job, 'progress')
                      }
                    >
                      {t('job.pickSteps')}
                    </button>
                  </div>
                  <textarea
                    className='handover-input'
                    rows={3}
                    required
                    value={handoverFormEditor.draft.progress_text}
                    disabled={busy}
                    placeholder={t('job.progressTextPlaceholder')}
                    onChange={(e) =>
                      patchHandoverFormDraft({ progress_text: e.target.value })
                    }
                  />
                </div>
                <div className='handover-report-label'>
                  <div className='handover-report-label-row'>
                    <span>
                      {t('job.handoverText')} <span aria-hidden='true'>*</span>
                    </span>
                    <button
                      type='button'
                      className='btn btn-sm'
                      disabled={busy}
                      onClick={() =>
                        openHandoverPickStepsModal(modal.job, 'handover')
                      }
                    >
                      {t('job.pickSteps')}
                    </button>
                  </div>
                  <textarea
                    className='handover-input'
                    rows={3}
                    required
                    value={handoverFormEditor.draft.handover_text}
                    disabled={busy}
                    placeholder={t('job.handoverTextPlaceholder')}
                    onChange={(e) =>
                      patchHandoverFormDraft({ handover_text: e.target.value })
                    }
                  />
                </div>
                <div
                  className='handover-crew-groups'
                  role='group'
                  aria-label='Crew'
                >
                  <section className='handover-crew-group handover-crew-group--prev'>
                    <div className='handover-report-label-row'>
                      <span className='handover-crew-group-title'>
                        {t('job.prevMp')}
                      </span>
                      <button
                        type='button'
                        className='btn btn-sm'
                        disabled={busy}
                        onClick={() => openPrevMpPicker(modal.job)}
                      >
                        {t('job.prevMpPick')}
                      </button>
                    </div>
                    <p className='step-hint' style={{ margin: '4px 0 6px' }}>
                      {t('job.prevMpHint')}
                    </p>
                    <p className='handover-plan-mp-summary'>
                      {prevMpDraftSummary || t('job.prevMpNone')}
                    </p>
                    <p className='step-hint' style={{ margin: '4px 0 0' }}>
                      {t('job.prevMpSelected').replace(
                        '{n}',
                        String(
                          handoverFormEditor.draft.prev_mp_technician_ids.length
                        )
                      )}
                    </p>
                  </section>
                  <section className='handover-crew-group handover-crew-group--now'>
                    <div className='handover-report-label-row'>
                      <span className='handover-crew-group-title'>
                        {t('job.nowCrew')}
                      </span>
                      <button
                        type='button'
                        className='btn btn-sm'
                        disabled={busy}
                        onClick={() => openNowCrewPicker(modal.job)}
                      >
                        {t('job.nowCrewPick')}
                      </button>
                    </div>
                    <p className='step-hint' style={{ margin: '4px 0 6px' }}>
                      {t('job.nowCrewHint')}
                    </p>
                    <p className='handover-plan-mp-summary'>
                      {nowCrewDraftSummary || t('job.nowCrewNone')}
                    </p>
                    <p className='step-hint' style={{ margin: '4px 0 0' }}>
                      {t('job.nowCrewSelected').replace(
                        '{n}',
                        String(
                          handoverFormEditor.draft.now_crew_technician_ids
                            .length
                        )
                      )}
                    </p>
                  </section>
                  <section className='handover-crew-group handover-crew-group--next'>
                    <div className='handover-report-label-row'>
                      <span className='handover-crew-group-title'>
                        {t('job.nextCrew')}
                      </span>
                      <button
                        type='button'
                        className='btn btn-sm'
                        disabled={busy}
                        onClick={() => openNextCrewPicker(modal.job)}
                      >
                        {t('job.nextCrewPick')}
                      </button>
                    </div>
                    <p className='step-hint' style={{ margin: '4px 0 6px' }}>
                      {t('job.nextCrewHint')}
                    </p>
                    <p className='handover-plan-mp-summary'>
                      {nextCrewDraftSummary || t('job.nextCrewNone')}
                    </p>
                    <p className='step-hint' style={{ margin: '4px 0 0' }}>
                      {t('job.nextCrewSelected').replace(
                        '{n}',
                        String(
                          handoverFormEditor.draft.next_crew_technician_ids
                            .length
                        )
                      )}
                    </p>
                  </section>
                  <section className='handover-crew-group handover-crew-group--plan'>
                    <div className='handover-report-label-row'>
                      <span className='handover-crew-group-title'>
                        {t('job.planMp')}
                      </span>
                      <button
                        type='button'
                        className='btn btn-sm'
                        disabled={busy}
                        onClick={() => openPlanMpPicker(modal.job)}
                      >
                        {t('job.planMpPick')}
                      </button>
                    </div>
                    <p className='step-hint' style={{ margin: '4px 0 6px' }}>
                      {t('job.planMpHint')}
                    </p>
                    <p className='handover-plan-mp-summary'>
                      {planMpDraftSummary || t('job.planMpNone')}
                    </p>
                    <p className='step-hint' style={{ margin: '4px 0 0' }}>
                      {t('job.planMpSelected').replace(
                        '{n}',
                        String(
                          handoverFormEditor.draft.plan_technician_ids.length
                        )
                      )}
                    </p>
                  </section>
                </div>
                <label>
                  Note
                  <input
                    type='text'
                    value={handoverFormEditor.draft.note}
                    disabled={busy}
                    placeholder='Note'
                    onChange={(e) =>
                      patchHandoverFormDraft({ note: e.target.value })
                    }
                  />
                </label>
                <label className='check-row' style={{ alignItems: 'center' }}>
                  <input
                    type='checkbox'
                    checked={handoverFormEditor.draft.done}
                    disabled={busy}
                    onChange={(e) =>
                      patchHandoverFormDraft({ done: e.target.checked })
                    }
                  />
                  <span>Done</span>
                </label>
                <p className='step-hint' style={{ margin: 0 }}>
                  {t('job.handoverWaHint')}
                </p>
                <div className='actions'>
                  <button
                    className='btn'
                    type='button'
                    disabled={busy}
                    onClick={closeHandoverFormEditor}
                  >
                    Batal
                  </button>
                  <button
                    className='btn btn-primary'
                    type='button'
                    disabled={
                      busy ||
                      !handoverFormEditor.draft.shift_date.trim() ||
                      !handoverFormEditor.draft.progress_text.trim() ||
                      !handoverFormEditor.draft.handover_text.trim()
                    }
                    onClick={() => void saveHandoverFormEditor(modal.job)}
                  >
                    <BusyLabel
                      busy={busy}
                      idle={
                        handoverFormEditor.mode === 'create'
                          ? t('job.handoverFormSaveCreate')
                          : t('job.handoverFormSaveEdit')
                      }
                      pending='Menyimpan...'
                    />
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'handover-prev-mp' && (
          <div
            className='modal-backdrop'
            onClick={() => cancelPrevMpPicker(modal.job)}
          >
            <div
              className='modal modal-wide modal-handover-plan-mp'
              onClick={(e) => e.stopPropagation()}
              role='dialog'
              aria-modal='true'
              aria-labelledby='handover-prev-mp-title'
            >
              <div className='modal-header'>
                <h3 id='handover-prev-mp-title'>{t('job.prevMpTitle')}</h3>
              </div>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.job.title} — {modal.job.unit}
              </p>
              <p className='step-hint' style={{ margin: '0 0 10px' }}>
                {t('job.prevMpHint')}
              </p>
              <div className='form'>
                <label>
                  Cari teknisi
                  <div
                    className='panel-search-row'
                    style={{ justifyContent: 'stretch', marginTop: 4 }}
                  >
                    <div className='search-pair'>
                      <input
                        className='panel-search'
                        style={{ maxWidth: 'none' }}
                        type='search'
                        value={prevMpDraft}
                        disabled={busy}
                        placeholder={t('job.prevMpSearch')}
                        autoFocus
                        onChange={(e) => {
                          const v = e.target.value;
                          setPrevMpDraft(v);
                          if (!v.trim()) {
                            setPrevMpQuery('');
                            setPrevMpPage(1);
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            setPrevMpQuery(prevMpDraft.trim());
                            setPrevMpPage(1);
                          }
                        }}
                      />
                      <button
                        type='button'
                        className='btn'
                        aria-label='Cari'
                        disabled={busy}
                        onClick={() => {
                          setPrevMpQuery(prevMpDraft.trim());
                          setPrevMpPage(1);
                        }}
                      >
                        <SearchIcon />
                      </button>
                    </div>
                    {prevMpQuery ? (
                      <button
                        type='button'
                        className='btn'
                        disabled={busy}
                        onClick={() => {
                          setPrevMpDraft('');
                          setPrevMpQuery('');
                          setPrevMpPage(1);
                        }}
                      >
                        Reset
                      </button>
                    ) : null}
                  </div>
                </label>
                <div className='check-list check-list-paged handover-plan-mp-list'>
                  {nextCrewPoolQuery.isLoading &&
                    prevMpSelectableTechs.length === 0 && (
                      <span className='step-hint'>Memuat...</span>
                    )}
                  {!nextCrewPoolQuery.isLoading &&
                    prevMpSelectableTechs.length === 0 && (
                      <span className='step-hint'>
                        {prevMpQuery
                          ? t('job.prevMpNoMatch')
                          : t('job.prevMpEmpty')}
                      </span>
                    )}
                  {pagedPrevMpTechs.map((tech) => {
                    const checked = prevMpStagingIds.includes(tech.id);
                    return (
                      <label key={tech.id} className='check-item'>
                        <input
                          type='checkbox'
                          checked={checked}
                          disabled={busy}
                          onChange={() => {
                            setPrevMpStagingIds((prev) =>
                              checked
                                ? prev.filter((id) => id !== tech.id)
                                : [...prev, tech.id]
                            );
                          }}
                        />
                        <span>
                          {tech.name}
                          {tech.sn ? (
                            <span style={{ color: 'var(--muted)' }}>
                              {' '}
                              — {tech.sn}
                            </span>
                          ) : null}
                        </span>
                      </label>
                    );
                  })}
                </div>
                {prevMpSelectableTechs.length > TECH_PAGE_SIZE ? (
                  <Pager
                    page={prevMpPageSafe}
                    totalPages={prevMpTotalPages}
                    onChange={setPrevMpPage}
                  />
                ) : null}
                <p className='step-hint' style={{ margin: '6px 0 0' }}>
                  {t('job.prevMpSelected').replace(
                    '{n}',
                    String(prevMpStagingIds.length)
                  )}
                </p>
                <div className='actions'>
                  <button
                    className='btn'
                    type='button'
                    disabled={busy}
                    onClick={() => cancelPrevMpPicker(modal.job)}
                  >
                    Batal
                  </button>
                  <button
                    className='btn'
                    type='button'
                    disabled={busy}
                    onClick={() =>
                      setPrevMpStagingIds(assigneeIdsFromJob(modal.job))
                    }
                  >
                    {t('job.prevMpFromAssignees')}
                  </button>
                  <button
                    className='btn'
                    type='button'
                    disabled={busy || prevMpStagingIds.length === 0}
                    onClick={() => setPrevMpStagingIds([])}
                  >
                    {t('job.prevMpClear')}
                  </button>
                  <button
                    className='btn btn-primary'
                    type='button'
                    disabled={busy}
                    onClick={() => applyPrevMpPicker(modal.job)}
                  >
                    {t('job.prevMpApply')}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'handover-now-crew' && (
          <div
            className='modal-backdrop'
            onClick={() => cancelNowCrewPicker(modal.job)}
          >
            <div
              className='modal modal-wide modal-handover-plan-mp'
              onClick={(e) => e.stopPropagation()}
              role='dialog'
              aria-modal='true'
              aria-labelledby='handover-now-crew-title'
            >
              <div className='modal-header'>
                <h3 id='handover-now-crew-title'>{t('job.nowCrewTitle')}</h3>
              </div>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.job.title} — {modal.job.unit}
              </p>
              <p className='step-hint' style={{ margin: '0 0 10px' }}>
                {t('job.nowCrewHint')}
              </p>
              <div className='form'>
                <label>
                  Cari teknisi
                  <div
                    className='panel-search-row'
                    style={{ justifyContent: 'stretch', marginTop: 4 }}
                  >
                    <div className='search-pair'>
                      <input
                        className='panel-search'
                        style={{ maxWidth: 'none' }}
                        type='search'
                        value={nowCrewDraft}
                        disabled={busy}
                        placeholder={t('job.nowCrewSearch')}
                        autoFocus
                        onChange={(e) => {
                          const v = e.target.value;
                          setNowCrewDraft(v);
                          if (!v.trim()) {
                            setNowCrewQuery('');
                            setNowCrewPage(1);
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            setNowCrewQuery(nowCrewDraft.trim());
                            setNowCrewPage(1);
                          }
                        }}
                      />
                      <button
                        type='button'
                        className='btn'
                        aria-label='Cari'
                        disabled={busy}
                        onClick={() => {
                          setNowCrewQuery(nowCrewDraft.trim());
                          setNowCrewPage(1);
                        }}
                      >
                        <SearchIcon />
                      </button>
                    </div>
                    {nowCrewQuery ? (
                      <button
                        type='button'
                        className='btn'
                        disabled={busy}
                        onClick={() => {
                          setNowCrewDraft('');
                          setNowCrewQuery('');
                          setNowCrewPage(1);
                        }}
                      >
                        Reset
                      </button>
                    ) : null}
                  </div>
                </label>
                <div className='check-list check-list-paged handover-plan-mp-list'>
                  {nextCrewPoolQuery.isLoading &&
                    nowCrewSelectableTechs.length === 0 && (
                      <span className='step-hint'>Memuat...</span>
                    )}
                  {!nextCrewPoolQuery.isLoading &&
                    nowCrewSelectableTechs.length === 0 && (
                      <span className='step-hint'>
                        {nowCrewQuery
                          ? t('job.nowCrewNoMatch')
                          : t('job.nowCrewEmpty')}
                      </span>
                    )}
                  {pagedNowCrewTechs.map((tech) => {
                    const checked = nowCrewStagingIds.includes(tech.id);
                    return (
                      <label key={tech.id} className='check-item'>
                        <input
                          type='checkbox'
                          checked={checked}
                          disabled={busy}
                          onChange={() => {
                            setNowCrewStagingIds((prev) =>
                              checked
                                ? prev.filter((id) => id !== tech.id)
                                : [...prev, tech.id]
                            );
                          }}
                        />
                        <span>
                          {tech.name}
                          {tech.sn ? (
                            <span style={{ color: 'var(--muted)' }}>
                              {' '}
                              — {tech.sn}
                            </span>
                          ) : null}
                        </span>
                      </label>
                    );
                  })}
                </div>
                {nowCrewSelectableTechs.length > TECH_PAGE_SIZE ? (
                  <Pager
                    page={nowCrewPageSafe}
                    totalPages={nowCrewTotalPages}
                    onChange={setNowCrewPage}
                  />
                ) : null}
                <p className='step-hint' style={{ margin: '6px 0 0' }}>
                  {t('job.nowCrewSelected').replace(
                    '{n}',
                    String(nowCrewStagingIds.length)
                  )}
                </p>
                <div className='actions'>
                  <button
                    className='btn'
                    type='button'
                    disabled={busy}
                    onClick={() => cancelNowCrewPicker(modal.job)}
                  >
                    Batal
                  </button>
                  <button
                    className='btn'
                    type='button'
                    disabled={busy}
                    onClick={() =>
                      setNowCrewStagingIds(
                        crewIdsUnderForeman(modal.job, [
                          ...(data?.technicians || []),
                          ...(nextCrewPoolQuery.data?.items || []),
                        ])
                      )
                    }
                  >
                    {t('job.nowCrewFromForeman')}
                  </button>
                  <button
                    className='btn'
                    type='button'
                    disabled={busy || nowCrewStagingIds.length === 0}
                    onClick={() => setNowCrewStagingIds([])}
                  >
                    {t('job.nowCrewClear')}
                  </button>
                  <button
                    className='btn btn-primary'
                    type='button'
                    disabled={busy}
                    onClick={() => applyNowCrewPicker(modal.job)}
                  >
                    {t('job.nowCrewApply')}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'handover-next-crew' && (
          <div
            className='modal-backdrop'
            onClick={() => cancelNextCrewPicker(modal.job)}
          >
            <div
              className='modal modal-wide modal-handover-plan-mp'
              onClick={(e) => e.stopPropagation()}
              role='dialog'
              aria-modal='true'
              aria-labelledby='handover-next-crew-title'
            >
              <div className='modal-header'>
                <h3 id='handover-next-crew-title'>{t('job.nextCrewTitle')}</h3>
              </div>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.job.title} — {modal.job.unit}
              </p>
              <p className='step-hint' style={{ margin: '0 0 10px' }}>
                {t('job.nextCrewHint')}
              </p>
              <div className='form'>
                <label>
                  Cari teknisi
                  <div
                    className='panel-search-row'
                    style={{ justifyContent: 'stretch', marginTop: 4 }}
                  >
                    <div className='search-pair'>
                      <input
                        className='panel-search'
                        style={{ maxWidth: 'none' }}
                        type='search'
                        value={nextCrewDraft}
                        disabled={busy}
                        placeholder={t('job.nextCrewSearch')}
                        autoFocus
                        onChange={(e) => {
                          const v = e.target.value;
                          setNextCrewDraft(v);
                          if (!v.trim()) {
                            setNextCrewQuery('');
                            setNextCrewPage(1);
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            setNextCrewQuery(nextCrewDraft.trim());
                            setNextCrewPage(1);
                          }
                        }}
                      />
                      <button
                        type='button'
                        className='btn'
                        aria-label='Cari'
                        disabled={busy}
                        onClick={() => {
                          setNextCrewQuery(nextCrewDraft.trim());
                          setNextCrewPage(1);
                        }}
                      >
                        <SearchIcon />
                      </button>
                    </div>
                    {nextCrewQuery ? (
                      <button
                        type='button'
                        className='btn'
                        disabled={busy}
                        onClick={() => {
                          setNextCrewDraft('');
                          setNextCrewQuery('');
                          setNextCrewPage(1);
                        }}
                      >
                        Reset
                      </button>
                    ) : null}
                  </div>
                </label>
                <div className='check-list check-list-paged handover-plan-mp-list'>
                  {nextCrewPoolQuery.isLoading &&
                    nextCrewSelectableTechs.length === 0 && (
                      <span className='step-hint'>Memuat...</span>
                    )}
                  {!nextCrewPoolQuery.isLoading &&
                    nextCrewSelectableTechs.length === 0 && (
                      <span className='step-hint'>
                        {nextCrewQuery
                          ? t('job.nextCrewNoMatch')
                          : t('job.nextCrewEmpty')}
                      </span>
                    )}
                  {pagedNextCrewTechs.map((tech) => {
                    const checked = nextCrewStagingIds.includes(tech.id);
                    return (
                      <label key={tech.id} className='check-item'>
                        <input
                          type='checkbox'
                          checked={checked}
                          disabled={busy}
                          onChange={() => {
                            setNextCrewStagingIds((prev) =>
                              checked
                                ? prev.filter((id) => id !== tech.id)
                                : [...prev, tech.id]
                            );
                          }}
                        />
                        <span>
                          {tech.name}
                          {tech.sn ? (
                            <span style={{ color: 'var(--muted)' }}>
                              {' '}
                              — {tech.sn}
                            </span>
                          ) : null}
                        </span>
                      </label>
                    );
                  })}
                </div>
                {nextCrewSelectableTechs.length > TECH_PAGE_SIZE ? (
                  <Pager
                    page={nextCrewPageSafe}
                    totalPages={nextCrewTotalPages}
                    onChange={setNextCrewPage}
                  />
                ) : null}
                <p className='step-hint' style={{ margin: '6px 0 0' }}>
                  {t('job.nextCrewSelected').replace(
                    '{n}',
                    String(nextCrewStagingIds.length)
                  )}
                </p>
                <div className='actions'>
                  <button
                    className='btn'
                    type='button'
                    disabled={busy}
                    onClick={() => cancelNextCrewPicker(modal.job)}
                  >
                    Batal
                  </button>
                  <button
                    className='btn'
                    type='button'
                    disabled={busy}
                    onClick={() =>
                      setNextCrewStagingIds(
                        crewIdsUnderForeman(modal.job, [
                          ...(data?.technicians || []),
                          ...(nextCrewPoolQuery.data?.items || []),
                        ])
                      )
                    }
                  >
                    {t('job.nextCrewFromForeman')}
                  </button>
                  <button
                    className='btn'
                    type='button'
                    disabled={busy || nextCrewStagingIds.length === 0}
                    onClick={() => setNextCrewStagingIds([])}
                  >
                    {t('job.nextCrewClear')}
                  </button>
                  <button
                    className='btn btn-primary'
                    type='button'
                    disabled={busy}
                    onClick={() => applyNextCrewPicker(modal.job)}
                  >
                    {t('job.nextCrewApply')}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'handover-plan-mp' && (
          <div
            className='modal-backdrop'
            onClick={() => cancelPlanMpPicker(modal.job)}
          >
            <div
              className='modal modal-wide modal-handover-plan-mp'
              onClick={(e) => e.stopPropagation()}
              role='dialog'
              aria-modal='true'
              aria-labelledby='handover-plan-mp-title'
            >
              <div className='modal-header'>
                <h3 id='handover-plan-mp-title'>{t('job.planMpTitle')}</h3>
              </div>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.job.title} — {modal.job.unit}
              </p>
              <p className='step-hint' style={{ margin: '0 0 10px' }}>
                {t('job.planMpHint')}
              </p>
              <div className='form'>
                <label>
                  Cari teknisi
                  <div
                    className='panel-search-row'
                    style={{ justifyContent: 'stretch', marginTop: 4 }}
                  >
                    <div className='search-pair'>
                      <input
                        className='panel-search'
                        style={{ maxWidth: 'none' }}
                        type='search'
                        value={planMpDraft}
                        disabled={busy}
                        placeholder={t('job.planMpSearch')}
                        autoFocus
                        onChange={(e) => {
                          const v = e.target.value;
                          setPlanMpDraft(v);
                          if (!v.trim()) {
                            setPlanMpQuery('');
                            setPlanMpPage(1);
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            setPlanMpQuery(planMpDraft.trim());
                            setPlanMpPage(1);
                          }
                        }}
                      />
                      <button
                        type='button'
                        className='btn'
                        aria-label='Cari'
                        disabled={busy}
                        onClick={() => {
                          setPlanMpQuery(planMpDraft.trim());
                          setPlanMpPage(1);
                        }}
                      >
                        <SearchIcon />
                      </button>
                    </div>
                    {planMpQuery ? (
                      <button
                        type='button'
                        className='btn'
                        disabled={busy}
                        onClick={() => {
                          setPlanMpDraft('');
                          setPlanMpQuery('');
                          setPlanMpPage(1);
                        }}
                      >
                        Reset
                      </button>
                    ) : null}
                  </div>
                </label>
                <div className='check-list check-list-paged handover-plan-mp-list'>
                  {planMpPoolQuery.isLoading &&
                    planMpSelectableTechs.length === 0 && (
                      <span className='step-hint'>Memuat...</span>
                    )}
                  {!planMpPoolQuery.isLoading &&
                    planMpSelectableTechs.length === 0 && (
                      <span className='step-hint'>
                        {planMpQuery
                          ? t('job.planMpNoMatch')
                          : t('job.planMpEmpty')}
                      </span>
                    )}
                  {pagedPlanMpTechs.map((tech) => {
                    const checked = planMpStagingIds.includes(tech.id);
                    return (
                      <label key={tech.id} className='check-item'>
                        <input
                          type='checkbox'
                          checked={checked}
                          disabled={busy}
                          onChange={() => {
                            setPlanMpStagingIds((prev) =>
                              checked
                                ? prev.filter((id) => id !== tech.id)
                                : [...prev, tech.id]
                            );
                          }}
                        />
                        <span>
                          {tech.name}
                          {tech.sn ? (
                            <span style={{ color: 'var(--muted)' }}>
                              {' '}
                              — {tech.sn}
                            </span>
                          ) : null}
                        </span>
                      </label>
                    );
                  })}
                </div>
                {planMpSelectableTechs.length > TECH_PAGE_SIZE ? (
                  <Pager
                    page={planMpPageSafe}
                    totalPages={planMpTotalPages}
                    onChange={setPlanMpPage}
                  />
                ) : null}
                <p className='step-hint' style={{ margin: '6px 0 0' }}>
                  {t('job.planMpSelected').replace(
                    '{n}',
                    String(planMpStagingIds.length)
                  )}
                </p>
                <div className='actions'>
                  <button
                    className='btn'
                    type='button'
                    disabled={busy}
                    onClick={() => cancelPlanMpPicker(modal.job)}
                  >
                    Batal
                  </button>
                  <button
                    className='btn'
                    type='button'
                    disabled={busy || planMpStagingIds.length === 0}
                    onClick={() => setPlanMpStagingIds([])}
                  >
                    {t('job.planMpClear')}
                  </button>
                  <button
                    className='btn btn-primary'
                    type='button'
                    disabled={busy}
                    onClick={() => applyPlanMpPicker(modal.job)}
                  >
                    {t('job.planMpApply')}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'handover-pick-steps' && (
          <div
            className='modal-backdrop'
            onClick={() => reopenHandoverFormModal(modal.job)}
          >
            <div
              className='modal modal-wide modal-handover-pick-steps'
              onClick={(e) => e.stopPropagation()}
              role='dialog'
              aria-modal='true'
              aria-labelledby='handover-pick-steps-title'
            >
              <div className='modal-header'>
                <h3 id='handover-pick-steps-title'>
                  {modal.field === 'progress'
                    ? t('job.pickStepsProgressTitle')
                    : t('job.pickStepsHandoverTitle')}
                </h3>
              </div>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.job.title} — {modal.job.unit}
              </p>
              <p className='step-hint' style={{ margin: '0 0 10px' }}>
                {modal.field === 'progress'
                  ? t('job.progressTextHint')
                  : t('job.handoverTextHint')}
              </p>
              <div className='handover-pick-steps-list check-list'>
                {(() => {
                  const candidates = handoverCandidateSteps(
                    modal.job,
                    modal.field
                  );
                  if (!candidates.length) {
                    return (
                      <span className='step-hint'>
                        {modal.field === 'progress'
                          ? t('job.progressStepsEmpty')
                          : t('job.handoverStepsEmpty')}
                      </span>
                    );
                  }
                  return candidates.map((step) => {
                    const checked = modal.selectedIds.includes(step.id);
                    return (
                      <label
                        key={step.id}
                        className={`handover-pick-step-item${
                          checked ? ' is-selected' : ''
                        }`}
                      >
                        <input
                          type='checkbox'
                          checked={checked}
                          disabled={busy}
                          onChange={(e) => {
                            const on = e.target.checked;
                            setModal((prev) => {
                              if (prev?.type !== 'handover-pick-steps')
                                return prev;
                              const ids = prev.selectedIds;
                              return {
                                ...prev,
                                selectedIds: on
                                  ? ids.includes(step.id)
                                    ? ids
                                    : [...ids, step.id]
                                  : ids.filter((id) => id !== step.id),
                              };
                            });
                          }}
                        />
                        <span className='handover-pick-step-body'>
                          <span className='handover-pick-step-name'>
                            {step.order}. {step.name}
                          </span>
                          <span
                            className={`handover-pick-status status-${step.status}`}
                          >
                            <span
                              className={`dot ${step.status}`}
                              aria-hidden
                            />
                            {step.status === 'in_progress'
                              ? t('job.stepStatus.in_progress')
                              : step.status === 'done'
                              ? t('job.stepStatus.done')
                              : t('job.stepStatus.pending')}
                          </span>
                        </span>
                      </label>
                    );
                  });
                })()}
              </div>
              <p className='step-hint' style={{ margin: '8px 0 0' }}>
                {t('job.pickStepsSelected').replace(
                  '{n}',
                  String(modal.selectedIds.length)
                )}
              </p>
              <div className='actions'>
                <button
                  className='btn'
                  type='button'
                  onClick={() => reopenHandoverFormModal(modal.job)}
                >
                  Batal
                </button>
                <button
                  className='btn btn-primary'
                  type='button'
                  disabled={busy || modal.selectedIds.length === 0}
                  onClick={() => {
                    const candidates = handoverCandidateSteps(
                      modal.job,
                      modal.field
                    );
                    const selectedSet = new Set(modal.selectedIds);
                    const names = candidates
                      .filter((s) => selectedSet.has(s.id))
                      .map((s) => s.name);
                    appendStepsToHandoverFormField(
                      modal.field === 'progress'
                        ? 'progress_text'
                        : 'handover_text',
                      names
                    );
                    reopenHandoverFormModal(modal.job);
                  }}
                >
                  {t('job.pickStepsApply')}
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'export-jobs' && (
          <div className='modal-backdrop manage-dialog' onClick={closeModal}>
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              <h3>{t('export.title')}</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {t('export.hint')}
              </p>
              <div className='form'>
                <label>
                  {t('export.scope')}
                  <select
                    value={exportForm.scope}
                    disabled={busy}
                    onChange={(e) =>
                      setExportForm((prev) => ({
                        ...prev,
                        scope: e.target.value as 'active' | 'queue',
                      }))
                    }
                  >
                    <option value='active'>{t('export.scopeActive')}</option>
                    <option value='queue'>{t('export.scopeQueue')}</option>
                  </select>
                </label>
                <label>
                  {t('export.dateField')}
                  <select
                    value={exportForm.dateField}
                    disabled={busy}
                    onChange={(e) =>
                      setExportForm((prev) => ({
                        ...prev,
                        dateField: e.target.value as
                          | 'created'
                          | 'started'
                          | 'completed',
                      }))
                    }
                  >
                    <option value='created'>{t('export.dateCreated')}</option>
                    <option value='started'>{t('export.dateStarted')}</option>
                    <option value='completed'>
                      {t('export.dateCompleted')}
                    </option>
                  </select>
                </label>
                <label>
                  {t('export.from')}
                  <input
                    type='date'
                    value={exportForm.dateFrom}
                    disabled={busy}
                    onChange={(e) =>
                      setExportForm((prev) => ({
                        ...prev,
                        dateFrom: e.target.value,
                      }))
                    }
                  />
                </label>
                <label>
                  {t('export.to')}
                  <input
                    type='date'
                    value={exportForm.dateTo}
                    disabled={busy}
                    onChange={(e) =>
                      setExportForm((prev) => ({
                        ...prev,
                        dateTo: e.target.value,
                      }))
                    }
                  />
                </label>
              </div>
              <p className='step-hint' style={{ marginTop: 8 }}>
                {t('export.hintDates')}
              </p>
              <div className='actions'>
                <button className='btn' onClick={closeModal} disabled={busy}>
                  {t('job.cancelAction')}
                </button>
                <button
                  className='btn btn-primary'
                  disabled={busy}
                  onClick={() => requestExportJobsReport()}
                >
                  <BusyLabel
                    busy={busy}
                    idle={t('export.action')}
                    pending={t('export.exporting')}
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'export-jobs-confirm' && (
          <div
            className='modal-backdrop manage-dialog'
            onClick={() => setModal({ type: 'export-jobs' })}
          >
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              <h3>{t('export.title')}</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {exportForm.scope === 'active'
                  ? t('export.scopeActive')
                  : t('export.scopeQueue')}
              </p>
              <p style={{ margin: '0 0 16px' }}>{t('export.confirm')}</p>
              <div className='actions'>
                <button
                  className='btn'
                  onClick={() => setModal({ type: 'export-jobs' })}
                  disabled={busy}
                >
                  {t('job.cancelAction')}
                </button>
                <button
                  className='btn btn-primary'
                  disabled={busy}
                  onClick={() => void exportJobsReport()}
                >
                  {t('export.confirmYes')}
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'print-pdf' && (
          <div className='modal-backdrop' onClick={closeModal}>
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              <h3>{t('job.printPdf')}</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.job.title} — {modal.job.unit}
              </p>
              <p style={{ margin: '0 0 16px' }}>{t('job.printPdfConfirm')}</p>
              <div className='actions'>
                <button className='btn' onClick={closeModal} disabled={busy}>
                  {t('job.cancelAction')}
                </button>
                <button
                  className='btn btn-primary'
                  disabled={busy}
                  onClick={() => void printJobPdf(modal.job)}
                >
                  {t('job.printPdfYes')}
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'process-alert' && (
          <div
            className='modal-backdrop'
            onClick={
              modal.phase === 'loading' ? undefined : dismissProcessAlert
            }
          >
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              <h3>{modal.title}</h3>
              {modal.phase === 'loading' ? (
                <div
                  className='process-alert-loading'
                  role='status'
                  aria-live='polite'
                >
                  <span className='spinner' aria-hidden='true' />
                  <p
                    style={{
                      margin: 0,
                      whiteSpace: 'pre-line',
                      textAlign: 'center',
                    }}
                  >
                    {modal.message}
                  </p>
                  <span className='step-hint'>Mohon tunggu...</span>
                </div>
              ) : (
                <>
                  <p
                    style={{
                      margin: '0 0 16px',
                      whiteSpace: 'pre-line',
                      color:
                        modal.phase === 'error' ? 'var(--red)' : 'var(--green)',
                    }}
                  >
                    {modal.message}
                  </p>
                  <div className='actions'>
                    <button
                      type='button'
                      className='btn btn-primary'
                      onClick={dismissProcessAlert}
                    >
                      OK
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        {modal?.type === 'logout' && (
          <div className='modal-backdrop' onClick={closeModal}>
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label={t('logout.leavingShort')} />}
              <h3>{t('logout.title')}</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {displayName
                  ? `${displayName} · ${userLevel}`
                  : t('logout.currentAccount')}
              </p>
              <p style={{ margin: '0 0 16px' }}>{t('logout.body')}</p>
              <div className='actions'>
                <button
                  className='btn'
                  onClick={closeModal}
                  disabled={busy || loggingOut}
                >
                  {t('logout.no')}
                </button>
                <button
                  className='btn btn-danger'
                  disabled={busy || loggingOut}
                  onClick={() => void handleLogout()}
                >
                  <BusyLabel
                    busy={loggingOut}
                    idle={t('logout.confirm')}
                    pending={t('logout.leavingShort')}
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'edit-profile' && (
          <div className='modal-backdrop' onClick={closeModal}>
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && (
                <BusyOverlay
                  label={
                    profileForm.name || profileForm.email || profileForm.phone
                      ? t('profile.saving')
                      : t('profile.loading')
                  }
                />
              )}
              <h3>{t('profile.title')}</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {t('profile.hint')}
              </p>
              {error && <div className='error'>{error}</div>}
              {profileChangeMsg && (
                <p style={{ color: 'var(--green)', marginTop: 0 }}>
                  {profileChangeMsg}
                </p>
              )}
              <div className='form'>
                <div>
                  <span style={{ display: 'block', marginBottom: 8 }}>
                    {t('profile.photo')}
                  </span>
                  <div className='profile-photo-row'>
                    <div className='profile-photo-preview'>
                      {profilePhotoDraft?.previewUrl ||
                      (!profilePhotoRemoved && profilePhotoUrl) ? (
                        <img
                          src={profilePhotoDraft?.previewUrl || profilePhotoUrl}
                          alt=''
                        />
                      ) : (
                        <PersonIcon size={32} />
                      )}
                    </div>
                    <div className='profile-photo-actions'>
                      <input
                        ref={profilePhotoInputRef}
                        type='file'
                        accept='image/jpeg,image/png,image/webp'
                        hidden
                        onChange={(e) =>
                          void onPickProfilePhoto(e.target.files?.[0])
                        }
                      />
                      <button
                        type='button'
                        className='btn'
                        disabled={busy}
                        onClick={() => profilePhotoInputRef.current?.click()}
                      >
                        {t('profile.photoPick')}
                      </button>
                      {(profilePhotoDraft ||
                        (!profilePhotoRemoved && profilePhotoUrl)) && (
                        <button
                          type='button'
                          className='btn'
                          disabled={busy}
                          onClick={() => {
                            setProfilePhotoDraft(null);
                            setProfilePhotoRemoved(true);
                          }}
                        >
                          {t('profile.photoRemove')}
                        </button>
                      )}
                    </div>
                  </div>
                  <span className='field-hint'>{t('profile.photoHint')}</span>
                </div>
                <label>
                  {t('profile.name')}
                  <input
                    value={profileForm.name}
                    onChange={(e) =>
                      setProfileForm({ ...profileForm, name: e.target.value })
                    }
                    autoComplete='name'
                    autoFocus
                  />
                </label>
                <label>
                  {t('profile.email')}
                  <input
                    type='email'
                    value={profileForm.email}
                    onChange={(e) =>
                      setProfileForm({ ...profileForm, email: e.target.value })
                    }
                    autoComplete='email'
                  />
                </label>
                <label>
                  {t('profile.phone')}
                  <input
                    type='tel'
                    value={profileForm.phone}
                    onChange={(e) =>
                      setProfileForm({ ...profileForm, phone: e.target.value })
                    }
                    autoComplete='tel'
                  />
                </label>
                <div className='actions'>
                  <button className='btn' onClick={closeModal} disabled={busy}>
                    Tutup
                  </button>
                  <button
                    className='btn btn-primary'
                    disabled={busy}
                    onClick={() => void saveOwnProfile()}
                  >
                    <BusyLabel
                      busy={busy}
                      idle={t('profile.save')}
                      pending={t('profile.saving')}
                    />
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'change-password' && (
          <div className='modal-backdrop' onClick={closeModal}>
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Memperbarui password...' />}
              <h3>Update password</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                Masukkan password saat ini dan password baru minimal 6 karakter.
              </p>
              {error && <div className='error'>{error}</div>}
              {passwordChangeMsg && (
                <p style={{ color: 'var(--green)', marginTop: 0 }}>
                  {passwordChangeMsg}
                </p>
              )}
              <div className='form'>
                <label>
                  Password saat ini *
                  <input
                    type='password'
                    value={passwordForm.currentPassword}
                    onChange={(e) =>
                      setPasswordForm({
                        ...passwordForm,
                        currentPassword: e.target.value,
                      })
                    }
                    autoComplete='current-password'
                    autoFocus
                  />
                </label>
                <label>
                  Password baru *
                  <input
                    type='password'
                    value={passwordForm.newPassword}
                    onChange={(e) =>
                      setPasswordForm({
                        ...passwordForm,
                        newPassword: e.target.value,
                      })
                    }
                    autoComplete='new-password'
                  />
                </label>
                <label>
                  Konfirmasi password baru *
                  <input
                    type='password'
                    value={passwordForm.confirmPassword}
                    onChange={(e) =>
                      setPasswordForm({
                        ...passwordForm,
                        confirmPassword: e.target.value,
                      })
                    }
                    autoComplete='new-password'
                  />
                </label>
                {passwordForm.confirmPassword &&
                  passwordForm.newPassword !== passwordForm.confirmPassword && (
                    <p className='error' style={{ margin: 0 }}>
                      Konfirmasi password baru belum cocok.
                    </p>
                  )}
                <div className='actions'>
                  <button className='btn' onClick={closeModal} disabled={busy}>
                    Tutup
                  </button>
                  <button
                    className='btn btn-primary'
                    disabled={
                      busy ||
                      !passwordForm.currentPassword ||
                      passwordForm.newPassword.length < 6 ||
                      passwordForm.newPassword !== passwordForm.confirmPassword
                    }
                    onClick={saveOwnPassword}
                  >
                    <BusyLabel
                      busy={busy}
                      idle='Update password'
                      pending='Memperbarui...'
                    />
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {(modal?.type === 'create' || modal?.type === 'edit') && (
          <div className='modal-backdrop' onClick={closeModal}>
            <div
              className={`modal${modal.type === 'create' ? ' modal-wide' : ''}`}
              onClick={(e) => e.stopPropagation()}
            >
              {busy && <BusyOverlay label='Menyimpan...' />}
              {modal.type === 'edit' ? (
                <div className='modal-header'>
                  <h3>Edit job</h3>
                  <div className='modal-header-actions'>
                    {!['done', 'cancelled'].includes(modal.job.status) && (
                      <button
                        className='btn btn-danger'
                        type='button'
                        disabled={busy || !modalManageOk}
                        onClick={() =>
                          setModal({ type: 'cancel-job', job: modal.job })
                        }
                      >
                        Cancel
                      </button>
                    )}
                    <button
                      className='btn btn-sm btn-danger'
                      type='button'
                      disabled={
                        busy ||
                        !canDeleteForJob(modal.job) ||
                        modal.job.status === 'done'
                      }
                      aria-label='Hapus'
                      onClick={() =>
                        setModal({ type: 'delete-job', job: modal.job })
                      }
                    >
                      <TrashIcon />
                      <span className='btn-label'>Hapus</span>
                    </button>
                  </div>
                </div>
              ) : (
                <h3>Job baru</h3>
              )}
              <div className='form form--lg'>
                {modal.type === 'create' && (
                  <>
                    <label>
                      Mode input
                      <select
                        value={form.mode}
                        onChange={(e) => {
                          const mode = e.target.value as 'template' | 'custom';
                          setTemplatePreview(null);
                          if (mode === 'custom') {
                            setForm({
                              mode,
                              category: '',
                              template_id: '',
                              steps: 'Diagnosis\nPerbaikan\nTest & QC',
                              estimated_minutes: '90',
                              title: '',
                              description: '',
                            });
                          } else {
                            setForm({
                              mode,
                              category: '',
                              template_id: '',
                              steps: '',
                              estimated_minutes: '90',
                              title: '',
                              description: '',
                            });
                          }
                        }}
                      >
                        <option value='template'>
                          Dari time frame (template)
                        </option>
                        <option value='custom'>Custom (manual)</option>
                      </select>
                    </label>
                    {form.mode === 'template' && (
                      <>
                        <label>
                          Jenis Template *
                          <select
                            value={form.category}
                            onChange={(e) => {
                              const category = e.target.value as
                                | JobTemplateCategory
                                | '';
                              setTemplatePreview(null);
                              setForm({
                                category,
                                template_id: '',
                                title: '',
                                steps: '',
                                estimated_minutes: '90',
                                description: '',
                              });
                            }}
                            required
                          >
                            <option value=''>Pilih Template</option>
                            <option value='engine'>Component Engine</option>
                            <option value='non_engine'>
                              Component Non Engine (Transmisi)
                            </option>
                            <option value='goh'>GOH</option>
                          </select>
                        </label>
                        <label>
                          Template Komponen/GOH Unit *
                          <SearchableSelect
                            value={form.template_id}
                            disabled={!form.category || templatesLoading}
                            required
                            placeholder={
                              templatesLoading
                                ? 'Memuat template...'
                                : 'Pilih Komponen / Unit'
                            }
                            emptyMessage='Tidak ada template yang cocok'
                            aria-label='Template Komponen/GOH Unit'
                            options={templateSummaries.map((t) => ({
                              value: t.id,
                              label: `${t.name} · ${
                                t.step_count
                              } step · ${formatStdLabel(t.std_minutes)}`,
                              searchText: `${t.name} ${t.id}`,
                            }))}
                            onChange={(next) => void applyJobTemplate(next)}
                          />
                        </label>
                      </>
                    )}
                  </>
                )}
                <label>
                  Judul *
                  <input
                    value={form.title}
                    onChange={(e) => setForm({ title: e.target.value })}
                    required
                  />
                </label>
                <label>
                  {t('job.priority')}
                  <SearchableSelect
                    value={form.priority || ''}
                    size='lg'
                    placeholder={t('job.priorityNone')}
                    emptyMessage='Tidak ada prioritas yang cocok'
                    aria-label={t('job.priority')}
                    options={prioritySelectOptions(form.priority).map((p) => ({
                      value: p.code,
                      label:
                        p.name && p.name !== p.code
                          ? `${p.code} — ${p.name}`
                          : p.code,
                      searchText: `${p.code} ${p.name || ''}`,
                    }))}
                    onChange={(next) => setForm({ priority: next })}
                  />
                </label>
                <label>
                  Unit *
                  <SearchableSelect
                    value={form.unit_id}
                    required
                    placeholder='Pilih Komponen / Unit'
                    emptyMessage='Tidak ada unit yang cocok'
                    aria-label='Unit'
                    options={(data?.units || [])
                      .filter(
                        (u) =>
                          u.active === '1' ||
                          (modal.type === 'edit' && u.id === form.unit_id)
                      )
                      .map((u) => ({
                        value: u.id,
                        label: `${u.code} — ${u.name}${
                          u.active !== '1' ? ' (nonaktif)' : ''
                        }`,
                        searchText: `${u.code} ${u.name} ${
                          u.serial_number || ''
                        }`,
                      }))}
                    onChange={(next) => setForm({ unit_id: next })}
                  />
                </label>
                <label>
                  {t('job.customer')} *
                  <SearchableSelect
                    value={form.customer_id}
                    required
                    placeholder={t('job.customerNone')}
                    emptyMessage='Tidak ada customer yang cocok'
                    aria-label={t('job.customer')}
                    options={[
                      ...catalogCustomers,
                      ...masterCustomers.filter(
                        (c) =>
                          !catalogCustomers.some((a) => a.id === c.id) &&
                          modal.type === 'edit' &&
                          c.id === form.customer_id
                      ),
                    ]
                      .filter(
                        (c) =>
                          c.active === '1' ||
                          (modal.type === 'edit' && c.id === form.customer_id)
                      )
                      .map((c) => ({
                        value: c.id,
                        label: `${c.code} — ${c.name}${
                          c.active !== '1' ? ' (nonaktif)' : ''
                        }`,
                        searchText: `${c.code} ${c.name}`,
                      }))}
                    onChange={(next) => setForm({ customer_id: next })}
                  />
                </label>
                <label>
                  {t('job.smu')}
                  <input
                    type='number'
                    min={0}
                    step='0.01'
                    value={form.smu}
                    onChange={(e) => setForm({ smu: e.target.value })}
                    placeholder='0.00'
                  />
                </label>
                <label>
                  {t('job.arrivedAt')} *
                  <input
                    type='datetime-local'
                    value={form.arrived_at}
                    onChange={(e) => setForm({ arrived_at: e.target.value })}
                    required
                  />
                </label>
                <label>
                  {t('job.promiseAt')}
                  <input
                    type='datetime-local'
                    value={form.promise_at}
                    onChange={(e) => setForm({ promise_at: e.target.value })}
                  />
                </label>
                <label>
                  {t('job.estRevision')}
                  <input
                    type='datetime-local'
                    value={form.est_revision_at}
                    onChange={(e) =>
                      setForm({ est_revision_at: e.target.value })
                    }
                  />
                </label>
                <label>
                  {t('job.releaseAt')}
                  <input
                    type='datetime-local'
                    value={form.release_at}
                    onChange={(e) => setForm({ release_at: e.target.value })}
                  />
                </label>
                <label>
                  Deskripsi *
                  <textarea
                    rows={3}
                    value={form.description}
                    onChange={(e) => setForm({ description: e.target.value })}
                    required
                  />
                </label>
                <div className='field'>
                  <span className='field-label'>{t('job.jobPhoto')}</span>
                  <StepPhotoPicker
                    existing={
                      modal.type === 'edit' ? visibleJobPhotos(modal.job) : []
                    }
                    drafts={jobPhotoDrafts}
                    onDraftsChange={setJobPhotoDrafts}
                    onRemoveExisting={(id) =>
                      setJobPhotoRemoveIds((ids) =>
                        ids.includes(id) ? ids : [...ids, id]
                      )
                    }
                    disabled={busy}
                    max={MAX_JOB_PHOTOS}
                    hint={t('job.jobPhotoHint')}
                    maxHint={t('job.jobPhotoMax').replace(
                      '{max}',
                      String(MAX_JOB_PHOTOS)
                    )}
                    emptyLabel={t('job.jobPhotoNone')}
                  />
                </div>
                <label>
                  Estimasi (menit) *
                  <input
                    type='number'
                    min={1}
                    value={form.estimated_minutes}
                    onChange={(e) =>
                      setForm({ estimated_minutes: e.target.value })
                    }
                    readOnly={isTemplateCreate && Boolean(form.template_id)}
                    required
                  />
                  {isTemplateCreate && form.template_id && (
                    <span className='field-hint'>
                      Standar time frame:{' '}
                      {formatStdLabel(Number(form.estimated_minutes) || 0)}
                    </span>
                  )}
                </label>
                {modal.type === 'create' &&
                  form.mode === 'template' &&
                  templatePreview && (
                    <div className='template-preview'>
                      <div className='template-preview-head'>
                        Tahapan dari template ({templatePreview.steps.length})
                      </div>
                      <div className='template-preview-body'>
                        {(() => {
                          const phases: {
                            phase: string;
                            steps: typeof templatePreview.steps;
                          }[] = [];
                          for (const step of templatePreview.steps
                            .slice()
                            .sort((a, b) => a.order - b.order)) {
                            const key = step.phase || 'General';
                            const last = phases[phases.length - 1];
                            if (!last || last.phase !== key) {
                              phases.push({ phase: key, steps: [step] });
                            } else {
                              last.steps.push(step);
                            }
                          }
                          return phases.map(({ phase, steps }) => (
                            <div key={phase} className='template-phase'>
                              <div className='template-phase-title'>
                                {phase}
                              </div>
                              <ul>
                                {steps.map((s) => (
                                  <li key={s.id}>
                                    <span>{s.name}</span>
                                    <span className='template-step-min'>
                                      {s.std_minutes > 0
                                        ? formatStdLabel(s.std_minutes)
                                        : '—'}
                                    </span>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          ));
                        })()}
                      </div>
                    </div>
                  )}
                {(modal.type === 'edit' ||
                  (modal.type === 'create' && form.mode === 'custom')) &&
                  (modal.type === 'create' ||
                    ['queued', 'assigned'].includes(modal.job.status)) && (
                    <label>
                      Tahapan (satu baris per step) *
                      <textarea
                        rows={4}
                        value={form.steps}
                        onChange={(e) => setForm({ steps: e.target.value })}
                        placeholder={'Diagnosis\nPerbaikan\nTest & QC'}
                        required
                      />
                    </label>
                  )}
                {modal.type === 'edit' &&
                  !['queued', 'assigned'].includes(modal.job.status) && (
                    <p
                      style={{
                        color: 'var(--muted)',
                        fontSize: '0.85rem',
                        margin: 0,
                      }}
                    >
                      Tahapan tidak bisa diubah karena job sudah berjalan.
                    </p>
                  )}
                <div className='actions'>
                  <button className='btn' onClick={closeModal} disabled={busy}>
                    Batal
                  </button>
                  <button
                    className='btn btn-primary'
                    disabled={
                      busy ||
                      !jobFormValid ||
                      (modal.type === 'edit' && modal.job.status === 'done')
                    }
                    onClick={modal.type === 'create' ? createJob : saveEditJob}
                  >
                    <BusyLabel
                      busy={busy}
                      idle={modal.type === 'create' ? 'Simpan' : 'Update'}
                      pending='Menyimpan...'
                    />
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'assign' && (
          <div className='modal-backdrop' onClick={closeModal}>
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay />}
              <h3>
                {modal.job.status === 'queued'
                  ? 'Assign teknisi'
                  : 'Ubah teknisi'}
              </h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.job.title} — pilih satu atau lebih
              </p>
              <div className='form'>
                <label>
                  Cari teknisi
                  <div
                    className='panel-search-row'
                    style={{ justifyContent: 'stretch', marginTop: 4 }}
                  >
                    <div className='search-pair'>
                      <input
                        className='panel-search'
                        style={{ maxWidth: 'none' }}
                        type='search'
                        value={assignDraft}
                        onChange={(e) => {
                          const v = e.target.value;
                          setAssignDraft(v);
                          if (!v.trim()) clearAssignSearch();
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            applyAssignSearch();
                          }
                        }}
                        placeholder='Nama atau SN...'
                        autoFocus
                      />
                      <button
                        type='button'
                        className='btn'
                        aria-label='Cari'
                        onClick={applyAssignSearch}
                      >
                        <SearchIcon />
                      </button>
                    </div>
                    {assignQuery && (
                      <button
                        type='button'
                        className='btn'
                        onClick={clearAssignSearch}
                      >
                        Reset
                      </button>
                    )}
                  </div>
                </label>
                <div className='check-list check-list-paged'>
                  {assignPoolQuery.isLoading &&
                    assignSelectableTechs.length === 0 && (
                      <span style={{ color: 'var(--muted)' }}>Memuat...</span>
                    )}
                  {!assignPoolQuery.isLoading &&
                    assignSelectableTechs.length === 0 && (
                      <span style={{ color: 'var(--muted)' }}>
                        {assignQuery
                          ? 'Tidak ada teknisi yang cocok'
                          : 'Tidak ada teknisi available'}
                      </span>
                    )}
                  {pagedAssignTechs.map((t) => {
                    const checked = assignTechIds.includes(t.id);
                    return (
                      <label className='check-item' key={t.id}>
                        <input
                          type='checkbox'
                          checked={checked}
                          onChange={() => toggleAssignTech(t.id)}
                        />
                        <span>
                          {t.name}
                          <span style={{ color: 'var(--muted)' }}>
                            {' '}
                            — {t.sn}
                          </span>
                          {t.id === assignTechIds[0] ? ' · lead' : ''}
                        </span>
                      </label>
                    );
                  })}
                </div>
                {assignSelectableTechs.length > TECH_PAGE_SIZE && (
                  <Pager
                    page={assignPickerPageSafe}
                    totalPages={assignPickerTotalPages}
                    onChange={setAssignPickerPage}
                  />
                )}
                <div className='assign-check-meta'>
                  <p
                    style={{
                      color: 'var(--muted)',
                      fontSize: '0.85rem',
                      margin: 0,
                    }}
                  >
                    Teknisi pertama yang dicentang menjadi lead. Dipilih:{' '}
                    {assignTechIds.length}
                  </p>
                  <button
                    type='button'
                    className='btn'
                    disabled={assignTechIds.length === 0}
                    onClick={clearAssignTechs}
                  >
                    {t('job.assignUncheckAll')}
                  </button>
                </div>
                <div className='actions'>
                  <button className='btn' onClick={closeModal}>
                    Batal
                  </button>
                  <button
                    className='btn btn-primary'
                    disabled={busy || assignTechIds.length === 0}
                    onClick={() =>
                      setModal({
                        type: 'confirm-assign',
                        job: modal.job,
                        techIds: [...assignTechIds],
                      })
                    }
                  >
                    Assign ({assignTechIds.length})
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'tech-status' && (
          <div className='modal-backdrop' onClick={closeModal}>
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Menyimpan...' />}
              <h3>Ubah status teknisi</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.tech.name} — {modal.tech.sn}
              </p>
              <p style={{ margin: '0 0 16px' }}>
                Ubah status dari <strong>{modal.tech.status}</strong> menjadi{' '}
                <strong>{modal.nextStatus}</strong>?
              </p>
              <div className='actions'>
                <button className='btn' onClick={closeModal} disabled={busy}>
                  Batal
                </button>
                <button
                  className='btn btn-primary'
                  disabled={busy}
                  onClick={confirmTechStatus}
                >
                  <BusyLabel
                    busy={busy}
                    idle={`Ya, set ${modal.nextStatus}`}
                    pending='Menyimpan...'
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'confirm-assign' && (
          <div
            className='modal-backdrop'
            onClick={() => setModal({ type: 'assign', job: modal.job })}
          >
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Memproses...' />}
              <h3>
                {modal.job.status === 'queued'
                  ? 'Konfirmasi assign'
                  : 'Konfirmasi ubah teknisi'}
              </h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.job.title} — {modal.job.unit}
              </p>
              <p style={{ margin: '0 0 8px' }}>
                {modal.job.status === 'queued'
                  ? `Assign ${modal.techIds.length} teknisi ke job ini?`
                  : `Ubah teknisi job ini menjadi ${modal.techIds.length} orang?`}
              </p>
              <ul
                style={{
                  margin: '0 0 16px',
                  paddingLeft: 18,
                  color: 'var(--muted)',
                }}
              >
                {modal.techIds.map((id, index) => {
                  const tech = assignTechLookup.get(id);
                  return (
                    <li key={id}>
                      {tech?.name || id}
                      {tech?.sn ? ` — ${tech.sn}` : ''}
                      {index === 0 ? ' · lead' : ''}
                    </li>
                  );
                })}
              </ul>
              <div className='actions'>
                <button
                  className='btn'
                  disabled={busy}
                  onClick={() => setModal({ type: 'assign', job: modal.job })}
                >
                  Kembali
                </button>
                <button
                  className='btn btn-primary'
                  disabled={busy}
                  onClick={() =>
                    runAction(modal.job.id, 'assign', {
                      technician_ids: modal.techIds,
                    })
                  }
                >
                  <BusyLabel
                    busy={busy}
                    idle={
                      modal.job.status === 'queued'
                        ? `Ya, assign (${modal.techIds.length})`
                        : `Ya, ubah (${modal.techIds.length})`
                    }
                    pending='Memproses...'
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'delegate-job' && (
          <div className='modal-backdrop' onClick={closeModal}>
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Memproses...' />}
              <h3>Delegasi job</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.job.title} — {modal.job.unit}
              </p>
              <p style={{ margin: '0 0 12px' }}>
                Kendali job dialihkan penuh ke foreman yang dipilih. Penugas
                asli tidak bisa manage atau mencabut delegasi. Superuser tetap
                bisa.
              </p>
              <label style={{ display: 'block', marginBottom: 16 }}>
                Foreman
                <select
                  className='panel-search'
                  style={{ maxWidth: 'none', width: '100%', marginTop: 6 }}
                  value={delegateForemanId}
                  disabled={busy}
                  onChange={(e) => setDelegateForemanId(e.target.value)}
                >
                  <option value=''>— Pilih foreman —</option>
                  {foremanOptions.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.name || u.username}
                    </option>
                  ))}
                </select>
              </label>
              <div className='actions'>
                <button className='btn' onClick={closeModal} disabled={busy}>
                  Batal
                </button>
                {modal.job.delegated_to_user_id && (
                  <button
                    className='btn btn-danger'
                    disabled={busy}
                    onClick={() => runAction(modal.job.id, 'undelegate')}
                  >
                    Cabut delegasi
                  </button>
                )}
                <button
                  className='btn btn-primary'
                  disabled={busy || !delegateForemanId}
                  onClick={() =>
                    runAction(modal.job.id, 'delegate', {
                      delegate_user_id: delegateForemanId,
                    })
                  }
                >
                  <BusyLabel
                    busy={busy}
                    idle='Simpan delegasi'
                    pending='Memproses...'
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'start-job' && (
          <div className='modal-backdrop' onClick={closeModal}>
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Memproses...' />}
              <h3>Start job</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.job.title} — {modal.job.unit}
              </p>
              <p style={{ margin: '0 0 16px' }}>
                {getStepMode(modal.job.id) === 'sequential' ? (
                  <>
                    Mulai job dalam mode <strong>Berurutan</strong>? Step
                    pertama akan otomatis aktif.
                  </>
                ) : (
                  <>
                    Mulai job dalam mode <strong>Parallel</strong>? Setelah
                    start, centang step lalu tekan{' '}
                    <strong>Start terpilih</strong>.
                  </>
                )}
              </p>
              <div className='actions'>
                <button className='btn' onClick={closeModal} disabled={busy}>
                  Batal
                </button>
                <button
                  className='btn btn-primary'
                  disabled={busy || !modalProgressOk}
                  onClick={() => {
                    const mode = getStepMode(modal.job.id);
                    runAction(modal.job.id, 'start', {
                      step_mode: mode,
                      auto_start_first: mode === 'sequential',
                    });
                  }}
                >
                  <BusyLabel
                    busy={busy}
                    idle='Ya, start job'
                    pending='Memproses...'
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'start-next-step' && (
          <div className='modal-backdrop' onClick={closeModal}>
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Memproses...' />}
              <h3>Lanjut step berikutnya</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.job.title} — {modal.job.unit}
              </p>
              <p style={{ margin: '0 0 16px' }}>
                Start step{' '}
                <strong>
                  {modal.step.order}. {modal.step.name}
                </strong>
                ?
              </p>
              <div className='actions'>
                <button className='btn' onClick={closeModal} disabled={busy}>
                  Batal
                </button>
                <button
                  className='btn btn-primary'
                  disabled={busy || !modalProgressOk}
                  onClick={() =>
                    runAction(modal.job.id, 'start_steps', {
                      step_ids: [modal.step.id],
                      step_mode: 'sequential',
                    })
                  }
                >
                  <BusyLabel
                    busy={busy}
                    idle='Ya, start step'
                    pending='Memproses...'
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'start-steps' && (
          <div className='modal-backdrop' onClick={closeModal}>
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Memproses...' />}
              <h3>Start step terpilih</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.job.title} — {modal.job.unit}
              </p>
              <p style={{ margin: '0 0 8px' }}>
                Start <strong>{modal.steps.length}</strong> step sekaligus (mode
                parallel)? Timer semua step mulai pada waktu yang sama.
              </p>
              <ul
                style={{
                  margin: '0 0 16px',
                  paddingLeft: 18,
                  color: 'var(--muted)',
                  maxHeight: 180,
                  overflowY: 'auto',
                }}
              >
                {modal.steps.map((s) => (
                  <li key={s.id}>
                    {s.order}. {s.name}
                  </li>
                ))}
              </ul>
              <div className='actions'>
                <button className='btn' onClick={closeModal} disabled={busy}>
                  Batal
                </button>
                <button
                  className='btn btn-primary'
                  disabled={busy || !modalProgressOk}
                  onClick={() =>
                    runAction(modal.job.id, 'start_steps', {
                      step_ids: modal.steps.map((s) => s.id),
                      step_mode: 'parallel',
                    })
                  }
                >
                  <BusyLabel
                    busy={busy}
                    idle='Ya, start bersamaan'
                    pending='Memproses...'
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'pause-job' && (
          <div className='modal-backdrop' onClick={closeModal}>
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Memproses...' />}
              <h3>Pause job</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.job.title} — {modal.job.unit}
              </p>
              <p style={{ margin: '0 0 16px' }}>
                Pause job ini? Timer akan berhenti sementara dan status menjadi{' '}
                <strong>paused</strong>.
              </p>
              <div className='actions'>
                <button className='btn' onClick={closeModal} disabled={busy}>
                  Tidak
                </button>
                <button
                  className='btn btn-primary'
                  disabled={busy || !modalProgressOk}
                  onClick={() => runAction(modal.job.id, 'pause')}
                >
                  <BusyLabel
                    busy={busy}
                    idle='Ya, pause'
                    pending='Memproses...'
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'resume-job' && (
          <div className='modal-backdrop' onClick={closeModal}>
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Memproses...' />}
              <h3>Resume job</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.job.title} — {modal.job.unit}
              </p>
              <p style={{ margin: '0 0 16px' }}>
                Lanjutkan job ini? Status kembali menjadi{' '}
                <strong>in progress</strong> dan timer berjalan lagi.
              </p>
              <div className='actions'>
                <button className='btn' onClick={closeModal} disabled={busy}>
                  Tidak
                </button>
                <button
                  className='btn btn-primary'
                  disabled={busy || !modalProgressOk}
                  onClick={() => runAction(modal.job.id, 'resume')}
                >
                  <BusyLabel
                    busy={busy}
                    idle='Ya, resume'
                    pending='Memproses...'
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'complete-step' && (
          <div className='modal-backdrop' onClick={closeModal}>
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Memproses...' />}
              <h3>Selesai step</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.job.title} — {modal.job.unit}
              </p>
              <p style={{ margin: '0 0 16px' }}>
                Tandai step{' '}
                <strong>
                  {modal.step.order}. {modal.step.name}
                </strong>{' '}
                sebagai selesai?
                {getStepMode(modal.job.id) === 'sequential' &&
                  (modal.job.current_steps?.length || 0) <= 1 && (
                    <>
                      {' '}
                      Step berikutnya akan <strong>otomatis dimulai</strong>.
                    </>
                  )}
              </p>
              {renderStepTechnicianPicker(modal.job, {
                locked: !modalProgressOk,
              })}
              <div className='step-note-thread step-note-thread--modal'>
                <span className='step-note-head'>
                  <MetaIcon>📝</MetaIcon>
                  {t('job.stepNote')}
                </span>
                {renderStepNoteThread(modal.step, { job: modal.job })}
              </div>
              <label
                className='field-hint'
                style={{ display: 'block', margin: '12px 0 6px' }}
              >
                {t('job.stepNoteAdd')}
                {!stepHasNote(modal.step) ? ' *' : ''}
              </label>
              <p className='field-hint' style={{ marginTop: 0 }}>
                {t('job.stepNoteRequired')}
              </p>
              <textarea
                className='step-note-field'
                value={stepNoteDraft}
                placeholder={t('job.stepNotePlaceholder')}
                disabled={busy || !modalCompleteOk}
                maxLength={4000}
                rows={4}
                onChange={(e) => setStepNoteDraft(e.target.value)}
              />
              <StepPhotoPicker
                existing={visibleStepPhotos(modal.step)}
                drafts={stepPhotoDrafts}
                onDraftsChange={setStepPhotoDrafts}
                onRemoveExisting={
                  modalCompleteOk
                    ? (id) =>
                        setStepPhotoRemoveIds((prev) =>
                          prev.includes(id) ? prev : [...prev, id]
                        )
                    : undefined
                }
                disabled={busy || !modalCompleteOk}
                required
              />
              <div className='actions'>
                <button className='btn' onClick={closeModal} disabled={busy}>
                  Tidak
                </button>
                <button
                  className='btn btn-primary'
                  disabled={
                    busy ||
                    !modalCompleteOk ||
                    (modalProgressOk &&
                      (modal.job.technicians?.length || 0) > 0 &&
                      stepTechnicianIds.length === 0) ||
                    !stepHasEvidence(modal.step) ||
                    !stepHasNoteText(modal.step, stepNoteDraft)
                  }
                  onClick={() => {
                    const mode = getStepMode(modal.job.id);
                    const extraNote = stepNoteDraft.trim().slice(0, 4000);
                    runAction(modal.job.id, 'complete_step', {
                      step_id: modal.step.id,
                      step_mode: mode,
                      auto_next: mode === 'sequential',
                      ...(extraNote
                        ? { note: extraNote, note_id: newEntityId('SN') }
                        : {}),
                      ...(modalProgressOk && modal.job.technicians?.length
                        ? { technician_ids: stepTechnicianIds }
                        : {}),
                      ...stepPhotoActionPayload(),
                    });
                  }}
                >
                  <BusyLabel
                    busy={busy}
                    idle='Ya, selesai step'
                    pending='Memproses...'
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'step-technicians' && (
          <div className='modal-backdrop' onClick={closeModal}>
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Memproses...' />}
              <h3>{t('job.stepTechniciansEdit')}</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.job.title} — {modal.job.unit}
              </p>
              <p style={{ margin: '0 0 12px' }}>
                {t('job.steps')}{' '}
                <strong>
                  {modal.step.order}. {modal.step.name}
                </strong>
              </p>
              {renderStepTechnicianPicker(modal.job)}
              <div className='actions'>
                <button className='btn' onClick={closeModal} disabled={busy}>
                  Batal
                </button>
                <button
                  className='btn btn-primary'
                  disabled={
                    busy || !modalProgressOk || stepTechnicianIds.length === 0
                  }
                  onClick={() =>
                    runAction(modal.job.id, 'set_step_technicians', {
                      step_id: modal.step.id,
                      technician_ids: stepTechnicianIds,
                    })
                  }
                >
                  <BusyLabel
                    busy={busy}
                    idle={t('job.stepTechniciansSave')}
                    pending='Memproses...'
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'step-note' && (
          <div className='modal-backdrop' onClick={closeModal}>
            <div
              className='modal modal-step-note'
              onClick={(e) => e.stopPropagation()}
            >
              {busy && <BusyOverlay label='Memproses...' />}
              <div className='modal-body'>
                <h3>{t('job.stepNoteEdit')}</h3>
                <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                  {modal.job.title} — {modal.job.unit}
                </p>
                <p style={{ margin: '0 0 12px' }}>
                  {t('job.steps')}{' '}
                  <strong>
                    {modal.step.order}. {modal.step.name}
                  </strong>
                </p>
                <div className='step-note-thread step-note-thread--modal'>
                  <span className='step-note-head'>
                    <MetaIcon>📝</MetaIcon>
                    {t('job.stepNote')}
                  </span>
                  {renderStepNoteThread(modal.step, {
                    allowEdit: true,
                    job: modal.job,
                  })}
                </div>
                {stepNoteEditingId ? (
                  <p className='field-hint' style={{ marginTop: 0 }}>
                    {t('job.stepNoteChangeHint')}
                  </p>
                ) : (
                  <p className='field-hint' style={{ marginTop: 0 }}>
                    {t('job.stepNoteHint')} {t('job.stepNoteRequired')}
                  </p>
                )}
                <label
                  className='field-hint'
                  style={{ display: 'block', margin: '0 0 6px' }}
                >
                  {stepNoteEditingId
                    ? t('job.stepNoteChange')
                    : t('job.stepNoteAdd')}
                </label>
                <textarea
                  className='step-note-field'
                  value={stepNoteDraft}
                  placeholder={t('job.stepNotePlaceholder')}
                  disabled={
                    busy ||
                    (stepNoteEditingId
                      ? !canNotesDeleteForJob(modal.job)
                      : !modalEvidenceOk)
                  }
                  maxLength={4000}
                  rows={4}
                  onChange={(e) => setStepNoteDraft(e.target.value)}
                />
                {(() => {
                  const liveStep =
                    jobMap[modal.job.id]?.steps.find(
                      (s) => s.id === modal.step.id
                    ) || modal.step;
                  const editing = stepNoteEditingId
                    ? notesForStepDisplay(liveStep, modal.job.id).find(
                        (n) => n.id === stepNoteEditingId
                      )
                    : undefined;
                  const pdfLocked = stepNoteEditingId
                    ? !canNotesDeleteForJob(modal.job)
                    : !modalEvidenceOk;
                  return (
                    <StepNotePdfPicker
                      existingName={editing?.file_original_name}
                      existingUrl={editing?.file_url}
                      draft={stepNotePdfDraft}
                      removed={stepNotePdfRemove}
                      disabled={busy || pdfLocked}
                      onDraftChange={(d) => {
                        setStepNotePdfDraft(d);
                        if (d) setStepNotePdfRemove(false);
                      }}
                      onRemoveExisting={
                        editing?.file_id || editing?.file_name
                          ? () => {
                              setStepNotePdfDraft(null);
                              setStepNotePdfRemove(true);
                            }
                          : undefined
                      }
                    />
                  );
                })()}
              </div>
              <div className='actions'>
                <button className='btn' onClick={closeModal} disabled={busy}>
                  {t('job.cancelAction')}
                </button>
                {stepNoteEditingId ? (
                  <>
                    <button
                      className='btn'
                      disabled={busy}
                      onClick={() => {
                        setStepNoteEditingId('');
                        setStepNoteDraft('');
                        setStepNotePdfDraft(null);
                        setStepNotePdfRemove(false);
                      }}
                    >
                      {t('job.stepNoteChangeCancel')}
                    </button>
                    {canNotesDeleteForJob(modal.job) && (
                      <button
                        className='btn btn-primary'
                        disabled={
                          busy ||
                          !stepNoteDraft.trim() ||
                          (stepNoteDraft.trim() ===
                            (hydrateStepNotes(modal.step).find(
                              (n) => n.id === stepNoteEditingId
                            )?.body || '') &&
                            !stepNotePdfDraft &&
                            !stepNotePdfRemove)
                        }
                        onClick={() =>
                          runAction(modal.job.id, 'edit_step_note', {
                            step_id: modal.step.id,
                            note_id: stepNoteEditingId,
                            note: stepNoteDraft.trim().slice(0, 4000),
                            edited_by_name: displayName,
                            edited_by_user_id: userId,
                            ...(stepNotePdfDraft
                              ? {
                                  file_base64: stepNotePdfDraft.base64,
                                  file_mime: stepNotePdfDraft.mime,
                                  file_name: stepNotePdfDraft.name,
                                }
                              : stepNotePdfRemove
                              ? { remove_file: true }
                              : {}),
                          })
                        }
                      >
                        <BusyLabel
                          busy={busy}
                          idle={t('job.stepNoteChangeSave')}
                          pending={t('job.saving')}
                        />
                      </button>
                    )}
                  </>
                ) : (
                  modalEvidenceOk && (
                    <button
                      className='btn btn-primary'
                      disabled={busy || !stepNoteDraft.trim()}
                      onClick={() =>
                        runAction(modal.job.id, 'set_step_note', {
                          step_id: modal.step.id,
                          note: stepNoteDraft.trim().slice(0, 4000),
                          note_id: newEntityId('SN'),
                          ...(stepNotePdfDraft
                            ? {
                                file_base64: stepNotePdfDraft.base64,
                                file_mime: stepNotePdfDraft.mime,
                                file_name: stepNotePdfDraft.name,
                              }
                            : {}),
                        })
                      }
                    >
                      <BusyLabel
                        busy={busy}
                        idle={t('job.stepNoteSave')}
                        pending={t('job.saving')}
                      />
                    </button>
                  )
                )}
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'step-photo' && (
          <div className='modal-backdrop' onClick={closeModal}>
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Memproses...' />}
              <h3>{t('job.stepPhotoEdit')}</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.job.title} — {modal.job.unit}
              </p>
              <p style={{ margin: '0 0 12px' }}>
                {t('job.steps')}{' '}
                <strong>
                  {modal.step.order}. {modal.step.name}
                </strong>
              </p>
              <StepPhotoPicker
                existing={visibleStepPhotos(modal.step)}
                drafts={stepPhotoDrafts}
                onDraftsChange={setStepPhotoDrafts}
                onRemoveExisting={
                  modalEvidenceOk
                    ? (id) =>
                        setStepPhotoRemoveIds((prev) =>
                          prev.includes(id) ? prev : [...prev, id]
                        )
                    : undefined
                }
                disabled={busy || !modalEvidenceOk}
                required
              />
              {modal.step.photo_updated_by_name ? (
                <p className='field-hint'>
                  {t('job.stepPhotoBy', {
                    name: modal.step.photo_updated_by_name,
                  })}
                </p>
              ) : null}
              <div className='actions'>
                <button className='btn' onClick={closeModal} disabled={busy}>
                  {t('job.cancelAction')}
                </button>
                {modalEvidenceOk && (
                  <button
                    className='btn btn-primary'
                    disabled={
                      busy ||
                      (stepPhotoDrafts.length === 0 &&
                        stepPhotoRemoveIds.length === 0)
                    }
                    onClick={() =>
                      runAction(modal.job.id, 'set_step_photo', {
                        step_id: modal.step.id,
                        ...stepPhotoActionPayload(),
                      })
                    }
                  >
                    <BusyLabel
                      busy={busy}
                      idle={t('job.stepPhotoSave')}
                      pending={t('job.saving')}
                    />
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'complete-job' && (
          <div className='modal-backdrop' onClick={closeModal}>
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Memproses...' />}
              <h3>Complete job</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.job.title} — {modal.job.unit}
              </p>
              <p style={{ margin: '0 0 16px' }}>
                Selesaikan seluruh job ini? Job dipindah ke arsip{' '}
                <strong>completed</strong> di database dan dihapus dari daftar
                aktif. Teknisi akan dilepas.
              </p>
              {modal.job.steps.some(
                (s) => s.status !== 'done' && !stepHasPhoto(s)
              ) && (
                <p
                  className='field-hint'
                  style={{ color: 'var(--error-text)' }}
                >
                  {t('job.completeNeedPhotos')}{' '}
                  {modal.job.steps
                    .filter((s) => s.status !== 'done' && !stepHasPhoto(s))
                    .map((s) => `${s.order}. ${s.name}`)
                    .join(', ')}
                </p>
              )}
              {modal.job.steps.some(
                (s) => s.status !== 'done' && !stepHasNoteText(s)
              ) && (
                <p
                  className='field-hint'
                  style={{ color: 'var(--error-text)' }}
                >
                  {t('job.completeNeedNotes')}{' '}
                  {modal.job.steps
                    .filter((s) => s.status !== 'done' && !stepHasNoteText(s))
                    .map((s) => `${s.order}. ${s.name}`)
                    .join(', ')}
                </p>
              )}
              {(modal.job.handovers || []).some((h) => h.done !== '1') && (
                <p
                  className='field-hint'
                  style={{ color: 'var(--error-text)' }}
                >
                  {t('job.completeNeedHandovers')}{' '}
                  {(modal.job.handovers || [])
                    .filter((h) => h.done !== '1')
                    .map((h) => `#${h.order} ${h.title}`)
                    .join(', ')}
                </p>
              )}
              <div className='actions'>
                <button className='btn' onClick={closeModal} disabled={busy}>
                  Tidak
                </button>
                <button
                  className='btn btn-primary'
                  disabled={
                    busy ||
                    !modalProgressOk ||
                    modal.job.steps.some(
                      (s) => s.status !== 'done' && !stepHasPhoto(s)
                    ) ||
                    modal.job.steps.some(
                      (s) => s.status !== 'done' && !stepHasNoteText(s)
                    ) ||
                    (modal.job.handovers || []).some((h) => h.done !== '1')
                  }
                  onClick={() => runAction(modal.job.id, 'complete')}
                >
                  <BusyLabel
                    busy={busy}
                    idle='Ya, complete'
                    pending='Memproses...'
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'reopen-job' && (
          <div className='modal-backdrop' onClick={closeModal}>
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Memproses...' />}
              <h3>Buka kembali job</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.job.title} — {modal.job.unit}
              </p>
              <p style={{ margin: '0 0 16px' }}>
                Buka kembali job dari arsip{' '}
                {modal.job.status === 'cancelled' ? 'cancelled' : 'completed'}{' '}
                di database? Job dikembalikan ke daftar aktif
                {modal.job.status === 'done' || modal.job.started_at
                  ? ' dengan status paused'
                  : modal.job.technicians?.length
                  ? ' dengan status assigned'
                  : ' dengan status queued'}
                .
              </p>
              <div className='actions'>
                <button className='btn' onClick={closeModal} disabled={busy}>
                  Batal
                </button>
                <button
                  className='btn btn-primary'
                  disabled={busy || !canJobReopen}
                  onClick={() => runAction(modal.job.id, 'reopen')}
                >
                  <BusyLabel
                    busy={busy}
                    idle='Ya, buka kembali'
                    pending='Memproses...'
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'handover-to' && (
          <div
            className='modal-backdrop'
            onClick={() => {
              if (handoverFormEditor?.jobId === modal.job.id) {
                reopenHandoverFormModal(modal.job);
              } else {
                closeModal();
              }
            }}
          >
            <div
              className='modal modal-handover-to'
              onClick={(e) => e.stopPropagation()}
            >
              <h3>{t('job.handoverTo')}</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.job.title} — {modal.job.unit}
              </p>
              <label style={{ display: 'block', marginBottom: 8 }}>
                Cari
                <input
                  className='panel-search'
                  style={{ maxWidth: 'none', width: '100%', marginTop: 6 }}
                  type='search'
                  value={handoverToQuery}
                  onChange={(e) => setHandoverToQuery(e.target.value)}
                  placeholder={t('job.handoverToSearch')}
                  autoFocus
                  disabled={handoverToLoading}
                />
              </label>
              <div className='handover-to-list' role='listbox'>
                {handoverToLoading && (
                  <span className='handover-to-empty'>
                    {t('job.handoverToLoading')}
                  </span>
                )}
                {!handoverToLoading && handoverToFiltered.length === 0 && (
                  <span className='handover-to-empty'>
                    {t('job.handoverToEmpty')}
                  </span>
                )}
                {!handoverToLoading &&
                  pagedHandoverTo.map((u) => {
                    const label = userDisplayName(u);
                    const selected = modal.currentUserId
                      ? u.id === modal.currentUserId
                      : label === modal.current ||
                        u.username === modal.current ||
                        (u.name || '').trim() === modal.current;
                    const showUser =
                      u.username &&
                      u.username.toLowerCase() !== label.toLowerCase();
                    const levelLabel =
                      u.level === 'teknisi'
                        ? t('job.handoverToLevelTeknisi')
                        : t('job.handoverToLevelForeman');
                    return (
                      <button
                        type='button'
                        key={u.id}
                        role='option'
                        aria-selected={selected}
                        className={`handover-to-option${
                          selected ? ' is-selected' : ''
                        }`}
                        onClick={() => applyHandoverTo(u)}
                      >
                        <span>{label}</span>
                        <span className='handover-to-option-meta'>
                          {showUser ? `${u.username} · ` : ''}
                          {levelLabel}
                        </span>
                      </button>
                    );
                  })}
              </div>
              {handoverToFiltered.length > TECH_PAGE_SIZE && (
                <Pager
                  page={handoverToPageSafe}
                  totalPages={handoverToTotalPages}
                  onChange={setHandoverToPage}
                />
              )}
              <div className='actions'>
                <button
                  className='btn'
                  onClick={() => {
                    if (handoverFormEditor?.jobId === modal.job.id) {
                      reopenHandoverFormModal(modal.job);
                    } else {
                      closeModal();
                    }
                  }}
                >
                  {t('job.cancelAction')}
                </button>
                {modal.current ? (
                  <button className='btn' onClick={() => applyHandoverTo(null)}>
                    {t('job.handoverToNone')}
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'handover-delete' && (
          <div className='modal-backdrop' onClick={closeModal}>
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && (
                <BusyOverlay
                  label={
                    isNotePanelBusy(modal.job.id, 'handover', 'delete')
                      ? 'Menghapus...'
                      : 'Memproses...'
                  }
                />
              )}
              <h3>Hapus catatan handover</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.job.title} — {modal.job.unit}
              </p>
              <p style={{ margin: '0 0 16px' }}>
                Hapus item{' '}
                <strong>
                  #{modal.order} {modal.title}
                </strong>
                ?
              </p>
              <div className='actions'>
                <button className='btn' onClick={closeModal} disabled={busy}>
                  Batal
                </button>
                <button
                  className='btn btn-danger'
                  disabled={busy || !canNotesDeleteForJob(modal.job)}
                  onClick={() =>
                    removeHandover(
                      modal.job.id,
                      modal.handoverKey,
                      modal.handoverId
                    )
                  }
                >
                  <BusyLabel
                    busy={busy}
                    idle='Ya, hapus'
                    pending='Menghapus...'
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'part-loan-delete' && (
          <div className='modal-backdrop' onClick={closeModal}>
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && (
                <BusyOverlay
                  label={
                    isNotePanelBusy(modal.job.id, 'part-loan', 'delete')
                      ? 'Menghapus...'
                      : 'Memproses...'
                  }
                />
              )}
              <h3>Hapus peminjaman part</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.job.title} — {modal.job.unit}
              </p>
              <p style={{ margin: '0 0 16px' }}>
                Hapus item{' '}
                <strong>
                  #{modal.order} {modal.part_name}
                </strong>
                ?
              </p>
              <div className='actions'>
                <button className='btn' onClick={closeModal} disabled={busy}>
                  Batal
                </button>
                <button
                  className='btn btn-danger'
                  disabled={busy || !canNotesDeleteForJob(modal.job)}
                  onClick={() =>
                    removePartLoan(modal.job.id, modal.loanKey, modal.loanId)
                  }
                >
                  <BusyLabel
                    busy={busy}
                    idle='Ya, hapus'
                    pending='Menghapus...'
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'cancel-job' && (
          <div className='modal-backdrop' onClick={closeModal}>
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Memproses...' />}
              <h3>Cancel job</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.job.title} — {modal.job.unit}
              </p>
              <p style={{ margin: '0 0 16px' }}>
                Batalkan job ini? Job dipindah ke arsip{' '}
                <strong>cancelled</strong> di database dan dihapus dari daftar
                aktif. Teknisi yang terpasang akan dilepas.
              </p>
              <div className='actions'>
                <button className='btn' onClick={closeModal} disabled={busy}>
                  Tidak
                </button>
                <button
                  className='btn btn-danger'
                  disabled={busy}
                  onClick={confirmCancelJob}
                >
                  <BusyLabel
                    busy={busy}
                    idle='Ya, cancel'
                    pending='Memproses...'
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'delete-job' && (
          <div className='modal-backdrop' onClick={closeModal}>
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Menghapus...' />}
              <h3>Hapus job</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.job.title} — {modal.job.unit}
              </p>
              <p style={{ margin: '0 0 16px' }}>
                Hapus job ini dari daftar aktif? Data lengkap (job, steps,
                events, assignees, handover, part loans) akan di-backup ke arsip{' '}
                <strong>deleted</strong> di database sebelum dihapus.
              </p>
              <div className='actions'>
                <button className='btn' onClick={closeModal} disabled={busy}>
                  Tidak
                </button>
                <button
                  className='btn btn-danger'
                  disabled={busy}
                  onClick={removeJob}
                >
                  <BusyLabel
                    busy={busy}
                    idle='Ya, hapus'
                    pending='Menghapus...'
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'units' && (
          <div className='modal-backdrop master-backdrop' onClick={closeModal}>
            <div
              className='modal master-screen'
              role='dialog'
              aria-modal='true'
              aria-labelledby='master-units-title'
              onClick={(e) => e.stopPropagation()}
            >
              {busy && <BusyOverlay />}
              <div className='master-head'>
                <h3 id='master-units-title'>Master Unit</h3>
                <p className='master-lead'>
                  Data unit dipilih saat buat/edit job. Upload Excel untuk mass
                  input — header: Nomor unit, Model, Serial number, Status
                  (opsional).
                </p>
                {error && <div className='error'>{error}</div>}
                {unitImportMsg && (
                  <p style={{ color: 'var(--green)', marginTop: 0 }}>
                    {unitImportMsg}
                  </p>
                )}
                {canUnitCreate && (
                  <details className='master-tools'>
                    <summary>Upload / template Excel</summary>
                    <div className='master-tools-body form'>
                      <div className='actions' style={{ marginTop: 10 }}>
                        <a
                          className='btn'
                          href='/api/units/template'
                          download='template-upload-unit.xlsx'
                        >
                          Unduh template Excel
                        </a>
                      </div>
                      <label>
                        Mass upload Excel (.xlsx)
                        <input
                          type='file'
                          accept='.xlsx,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
                          disabled={busy}
                          onChange={(e) => {
                            const file = e.target.files?.[0];
                            e.target.value = '';
                            if (file) importUnitsFile(file);
                          }}
                        />
                      </label>
                    </div>
                  </details>
                )}
                <div
                  className='panel-search-row'
                  style={{ justifyContent: 'stretch' }}
                >
                  <div className='search-pair'>
                    <input
                      className='panel-search'
                      style={{ maxWidth: 'none' }}
                      type='search'
                      value={unitDraft}
                      onChange={(e) => {
                        const v = e.target.value;
                        setUnitDraft(v);
                        if (!v.trim()) clearUnitSearch();
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          applyUnitSearch();
                        }
                      }}
                      placeholder='Cari nomor unit, model, atau serial number...'
                      aria-label='Cari unit'
                      autoFocus
                    />
                    <button
                      type='button'
                      className='btn'
                      aria-label='Cari'
                      onClick={applyUnitSearch}
                    >
                      <SearchIcon />
                    </button>
                  </div>
                  {unitQuery && (
                    <button
                      type='button'
                      className='btn'
                      onClick={clearUnitSearch}
                    >
                      Reset
                    </button>
                  )}
                </div>
              </div>
              <div className='master-body'>
                <div className='check-list'>
                  {(data?.units || []).length === 0 && (
                    <span style={{ color: 'var(--muted)' }}>
                      Belum ada unit.
                    </span>
                  )}
                  {(data?.units || []).length > 0 &&
                    filteredUnits.length === 0 && (
                      <span style={{ color: 'var(--muted)' }}>
                        Tidak ada unit yang cocok.
                      </span>
                    )}
                  {pagedUnits.map((u) => (
                    <div
                      key={u.id}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        gap: 8,
                        alignItems: 'center',
                        padding: '6px 0',
                        borderBottom: '1px dashed var(--line-dashed)',
                      }}
                    >
                      <div>
                        <strong>{u.code}</strong>
                        <div
                          style={{ color: 'var(--muted)', fontSize: '0.9rem' }}
                        >
                          {u.name}
                          {u.serial_number ? ` · SN ${u.serial_number}` : ''}
                          {u.active !== '1' ? ' · nonaktif' : ''}
                        </div>
                      </div>
                      <div className='actions' style={{ marginTop: 0 }}>
                        <button
                          className='btn btn-sm btn-edit'
                          type='button'
                          disabled={busy || !canUnitUpdate}
                          aria-label='Edit'
                          onClick={() => openUnitEdit(u)}
                        >
                          <EditIcon />
                          <span className='btn-label'>Edit</span>
                        </button>
                        <button
                          className='btn btn-sm btn-danger'
                          type='button'
                          disabled={busy || !canUnitDelete}
                          aria-label='Hapus'
                          onClick={() =>
                            setModal({ type: 'delete-unit', unit: u })
                          }
                        >
                          <TrashIcon />
                          <span className='btn-label'>Hapus</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
                {filteredUnits.length > MASTER_PAGE_SIZE && (
                  <Pager
                    page={unitMasterPageSafe}
                    totalPages={unitMasterTotalPages}
                    onChange={setUnitMasterPage}
                  />
                )}
              </div>
              <div className='master-foot actions'>
                <button className='btn' onClick={closeModal}>
                  <CloseIcon />
                  <span className='btn-label'>Tutup</span>
                </button>
                <button
                  className='btn btn-primary'
                  disabled={busy || !canUnitCreate}
                  onClick={openUnitCreate}
                >
                  + Unit baru
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'unit-import-preview' && (
          <div className='modal-backdrop import-preview-backdrop'>
            <div
              className='modal import-preview-screen'
              role='dialog'
              aria-modal='true'
              aria-labelledby='unit-import-preview-title'
            >
              {busy && <BusyOverlay label='Mengimpor...' />}
              <div className='import-preview-head'>
                <h3 id='unit-import-preview-title'>Review import unit</h3>
                <p className='import-preview-lead'>
                  Centang baris OK yang ingin dimasukkan. Baris error tidak bisa
                  dipilih.
                </p>
                {error && <div className='error'>{error}</div>}
                <div className='import-preview-summary'>
                  <span className='import-preview-ok'>OK: {modal.okCount}</span>
                  <span className='import-preview-err'>
                    Error: {modal.errorCount}
                  </span>
                  <span>
                    Dipilih:{' '}
                    {
                      modal.rows.filter((r) => r.ok && modal.selected[r.row])
                        .length
                    }
                  </span>
                </div>
                <div className='import-preview-toolbar'>
                  <label className='import-preview-select-all'>
                    <input
                      type='checkbox'
                      checked={
                        modal.okCount > 0 &&
                        modal.rows
                          .filter((r) => r.ok)
                          .every((r) => modal.selected[r.row])
                      }
                      disabled={modal.okCount === 0 || busy}
                      onChange={(e) => {
                        const next: Record<number, boolean> = {
                          ...modal.selected,
                        };
                        for (const r of modal.rows) {
                          if (r.ok) next[r.row] = e.target.checked;
                        }
                        setModal({ ...modal, selected: next });
                      }}
                    />
                    Pilih semua OK
                  </label>
                </div>
              </div>
              <div className='import-preview-table-wrap'>
                <table className='import-preview-table'>
                  <thead>
                    <tr>
                      <th style={{ width: 36 }}></th>
                      <th>Baris</th>
                      <th>Status</th>
                      <th>Aksi</th>
                      <th>Nomor unit</th>
                      <th>Model</th>
                      <th>Serial number</th>
                      <th>Aktif</th>
                      <th>Keterangan</th>
                    </tr>
                  </thead>
                  <tbody>
                    {modal.rows.length === 0 && (
                      <tr>
                        <td colSpan={9} style={{ color: 'var(--muted)' }}>
                          Tidak ada baris data di file.
                        </td>
                      </tr>
                    )}
                    {modal.rows.map((r) => (
                      <tr
                        key={r.row}
                        className={r.ok ? 'import-row-ok' : 'import-row-err'}
                      >
                        <td>
                          <input
                            type='checkbox'
                            disabled={!r.ok || busy}
                            checked={Boolean(r.ok && modal.selected[r.row])}
                            onChange={(e) => {
                              setModal({
                                ...modal,
                                selected: {
                                  ...modal.selected,
                                  [r.row]: e.target.checked,
                                },
                              });
                            }}
                            aria-label={`Pilih baris ${r.row}`}
                          />
                        </td>
                        <td>{r.row}</td>
                        <td>
                          <span
                            className={
                              r.ok ? 'badge badge-ok' : 'badge badge-err'
                            }
                          >
                            {r.ok ? 'OK' : 'Error'}
                          </span>
                        </td>
                        <td>
                          {r.ok
                            ? r.action === 'update'
                              ? 'Update'
                              : 'Baru'
                            : '—'}
                        </td>
                        <td>{r.code || '—'}</td>
                        <td>{r.name || '—'}</td>
                        <td>{r.serial_number || '—'}</td>
                        <td>
                          {r.active === '0'
                            ? 'Nonaktif'
                            : r.active === '1'
                            ? 'Aktif'
                            : '—'}
                        </td>
                        <td className='import-preview-note'>
                          {r.error || (r.ok ? 'Siap diimpor' : '')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className='import-preview-foot actions'>
                <button
                  className='btn'
                  disabled={busy}
                  onClick={() => {
                    setError('');
                    setModal({ type: 'units' });
                  }}
                >
                  Batal
                </button>
                <button
                  className='btn btn-primary'
                  disabled={
                    busy ||
                    !modal.rows.some((r) => r.ok && modal.selected[r.row])
                  }
                  onClick={() => void commitUnitImportPreview()}
                >
                  Impor terpilih
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'unit-form' && (
          <div
            className='modal-backdrop'
            onClick={() => setModal({ type: 'units' })}
          >
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Menyimpan...' />}
              <h3>{modal.mode === 'create' ? 'Unit baru' : 'Edit unit'}</h3>
              <div className='form'>
                <label>
                  Nomor unit
                  <input
                    value={unitForm.code}
                    onChange={(e) =>
                      setUnitForm({ ...unitForm, code: e.target.value })
                    }
                    placeholder='Mis. E448'
                    required
                  />
                </label>
                <label>
                  Model
                  <input
                    value={unitForm.name}
                    onChange={(e) =>
                      setUnitForm({ ...unitForm, name: e.target.value })
                    }
                    placeholder='Mis. D10T'
                    required
                  />
                </label>
                <label>
                  Serial number
                  <input
                    value={unitForm.serial_number}
                    onChange={(e) =>
                      setUnitForm({
                        ...unitForm,
                        serial_number: e.target.value,
                      })
                    }
                    placeholder='Mis. CAT-123456'
                    required
                  />
                </label>
                {modal.mode === 'edit' && (
                  <label>
                    Status
                    <select
                      value={unitForm.active}
                      onChange={(e) =>
                        setUnitForm({ ...unitForm, active: e.target.value })
                      }
                    >
                      <option value='1'>Aktif</option>
                      <option value='0'>Nonaktif</option>
                    </select>
                  </label>
                )}
                <div className='actions'>
                  <button
                    className='btn'
                    onClick={() => setModal({ type: 'units' })}
                  >
                    Kembali
                  </button>
                  <button
                    className='btn btn-primary'
                    disabled={
                      busy ||
                      !unitForm.code ||
                      !unitForm.name ||
                      !unitForm.serial_number
                    }
                    onClick={saveUnit}
                  >
                    <BusyLabel
                      busy={busy}
                      idle='Simpan'
                      pending='Menyimpan...'
                    />
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'delete-unit' && (
          <div
            className='modal-backdrop'
            onClick={() => setModal({ type: 'units' })}
          >
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Menghapus...' />}
              <h3>Hapus unit</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.unit.code} — {modal.unit.name}
              </p>
              <p style={{ margin: '0 0 16px' }}>
                Hapus unit ini permanen? Jika masih dipakai job, penghapusan
                akan ditolak — nonaktifkan lewat Edit jika perlu.
              </p>
              <div className='actions'>
                <button
                  className='btn'
                  onClick={() => setModal({ type: 'units' })}
                >
                  Kembali
                </button>
                <button
                  className='btn btn-danger'
                  disabled={busy}
                  onClick={confirmDeleteUnit}
                >
                  <BusyLabel
                    busy={busy}
                    idle='Ya, hapus'
                    pending='Menghapus...'
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'customers' && (
          <div className='modal-backdrop master-backdrop' onClick={closeModal}>
            <div
              className='modal master-screen'
              role='dialog'
              aria-modal='true'
              aria-labelledby='master-customers-title'
              onClick={(e) => e.stopPropagation()}
            >
              {(busy || customersMasterLoading) && <BusyOverlay />}
              <div className='master-head'>
                <h3 id='master-customers-title'>{t('master.customerTitle')}</h3>
                <p className='master-lead'>{t('master.customerHint')}</p>
                {error && <div className='error'>{error}</div>}
              </div>
              <div className='master-body'>
                <div className='check-list'>
                  {masterCustomers.length === 0 && (
                    <span style={{ color: 'var(--muted)' }}>
                      {t('master.customerEmpty')}
                    </span>
                  )}
                  {masterCustomers.map((item) => (
                    <div
                      key={item.id}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        gap: 8,
                        alignItems: 'center',
                        padding: '6px 0',
                        borderBottom: '1px dashed var(--line-dashed)',
                      }}
                    >
                      <div>
                        <strong>{item.code}</strong>
                        <div
                          style={{ color: 'var(--muted)', fontSize: '0.9rem' }}
                        >
                          {item.name}
                          {item.active !== '1'
                            ? ` · ${t('master.customerInactive')}`
                            : ''}
                        </div>
                      </div>
                      <div className='actions' style={{ marginTop: 0 }}>
                        <button
                          className='btn btn-sm btn-edit'
                          type='button'
                          disabled={busy || !canCustomerUpdate}
                          aria-label='Edit'
                          onClick={() => openCustomerEdit(item)}
                        >
                          <EditIcon />
                          <span className='btn-label'>Edit</span>
                        </button>
                        <button
                          className='btn btn-sm btn-danger'
                          type='button'
                          disabled={busy || !canCustomerDelete}
                          aria-label='Hapus'
                          onClick={() =>
                            setModal({ type: 'delete-customer', item })
                          }
                        >
                          <TrashIcon />
                          <span className='btn-label'>Hapus</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
              <div className='master-foot actions'>
                <button className='btn' onClick={closeModal}>
                  <CloseIcon />
                  <span className='btn-label'>Tutup</span>
                </button>
                <button
                  className='btn btn-primary'
                  disabled={busy || !canCustomerCreate}
                  onClick={openCustomerCreate}
                >
                  {t('master.customerNew')}
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'customer-form' && (
          <div
            className='modal-backdrop'
            onClick={() => setModal({ type: 'customers' })}
          >
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Menyimpan...' />}
              <h3>
                {modal.mode === 'create'
                  ? t('master.customerNew')
                  : t('master.customerEdit')}
              </h3>
              <div className='form'>
                <label>
                  {t('master.customerCode')}
                  <input
                    value={customerForm.code}
                    onChange={(e) =>
                      setCustomerForm({
                        ...customerForm,
                        code: e.target.value.toUpperCase(),
                      })
                    }
                    placeholder='Mis. CUST01'
                    required
                  />
                </label>
                <label>
                  {t('master.customerName')}
                  <input
                    value={customerForm.name}
                    onChange={(e) =>
                      setCustomerForm({ ...customerForm, name: e.target.value })
                    }
                    placeholder='Mis. PT Contoh'
                    required
                  />
                </label>
                {modal.mode === 'edit' && (
                  <label>
                    {t('master.customerStatus')}
                    <select
                      value={customerForm.active}
                      onChange={(e) =>
                        setCustomerForm({
                          ...customerForm,
                          active: e.target.value,
                        })
                      }
                    >
                      <option value='1'>{t('master.customerActive')}</option>
                      <option value='0'>{t('master.customerInactive')}</option>
                    </select>
                  </label>
                )}
                <div className='actions'>
                  <button
                    className='btn'
                    onClick={() => setModal({ type: 'customers' })}
                  >
                    Kembali
                  </button>
                  <button
                    className='btn btn-primary'
                    disabled={
                      busy ||
                      !customerForm.code.trim() ||
                      !customerForm.name.trim()
                    }
                    onClick={() => void saveCustomer()}
                  >
                    <BusyLabel
                      busy={busy}
                      idle='Simpan'
                      pending='Menyimpan...'
                    />
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'delete-customer' && (
          <div
            className='modal-backdrop'
            onClick={() => setModal({ type: 'customers' })}
          >
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Menghapus...' />}
              <h3>{t('master.customerDelete')}</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.item.code} — {modal.item.name}
              </p>
              <p style={{ color: 'var(--muted)' }}>
                {t('master.customerDeleteHint')}
              </p>
              {error && <div className='error'>{error}</div>}
              <div className='actions'>
                <button
                  className='btn'
                  onClick={() => setModal({ type: 'customers' })}
                >
                  Batal
                </button>
                <button
                  className='btn btn-danger'
                  disabled={busy}
                  onClick={() => void confirmDeleteCustomer()}
                >
                  <BusyLabel
                    busy={busy}
                    idle='Ya, hapus'
                    pending='Menghapus...'
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'shifts' && (
          <div className='modal-backdrop master-backdrop' onClick={closeModal}>
            <div
              className='modal master-screen'
              role='dialog'
              aria-modal='true'
              aria-labelledby='master-shifts-title'
              onClick={(e) => e.stopPropagation()}
            >
              {(busy || shiftsMasterLoading) && <BusyOverlay />}
              <div className='master-head'>
                <h3 id='master-shifts-title'>{t('master.shiftTitle')}</h3>
                <p className='master-lead'>{t('master.shiftHint')}</p>
                {error && <div className='error'>{error}</div>}
              </div>
              <div className='master-body'>
                <div className='check-list'>
                  {masterShifts.length === 0 && (
                    <span style={{ color: 'var(--muted)' }}>
                      {t('master.shiftEmpty')}
                    </span>
                  )}
                  {masterShifts.map((item) => (
                    <div
                      key={item.id}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        gap: 8,
                        alignItems: 'center',
                        padding: '6px 0',
                        borderBottom: '1px dashed var(--line-dashed)',
                      }}
                    >
                      <div>
                        <strong>{item.name}</strong>
                        {item.active !== '1' && (
                          <div
                            style={{
                              color: 'var(--muted)',
                              fontSize: '0.9rem',
                            }}
                          >
                            {t('master.shiftInactive')}
                          </div>
                        )}
                      </div>
                      <div className='actions' style={{ marginTop: 0 }}>
                        <button
                          className='btn btn-sm btn-edit'
                          type='button'
                          disabled={busy || !canShiftUpdate}
                          aria-label='Edit'
                          onClick={() => openShiftEdit(item)}
                        >
                          <EditIcon />
                          <span className='btn-label'>Edit</span>
                        </button>
                        <button
                          className='btn btn-sm btn-danger'
                          type='button'
                          disabled={busy || !canShiftDelete}
                          aria-label='Hapus'
                          onClick={() =>
                            setModal({ type: 'delete-shift', item })
                          }
                        >
                          <TrashIcon />
                          <span className='btn-label'>Hapus</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
              <div className='master-foot actions'>
                <button className='btn' onClick={closeModal}>
                  <CloseIcon />
                  <span className='btn-label'>Tutup</span>
                </button>
                <button
                  className='btn btn-primary'
                  disabled={busy || !canShiftCreate}
                  onClick={openShiftCreate}
                >
                  {t('master.shiftNew')}
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'shift-form' && (
          <div
            className='modal-backdrop'
            onClick={() => setModal({ type: 'shifts' })}
          >
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Menyimpan...' />}
              <h3>
                {modal.mode === 'create'
                  ? t('master.shiftNew')
                  : t('master.shiftEdit')}
              </h3>
              {error && <div className='error'>{error}</div>}
              <div className='form'>
                <label>
                  {t('master.shiftName')}
                  <input
                    value={shiftForm.name}
                    onChange={(e) =>
                      setShiftForm({ ...shiftForm, name: e.target.value })
                    }
                    placeholder='Mis. Shift Pagi'
                    required
                  />
                </label>
                {modal.mode === 'edit' && (
                  <label>
                    {t('master.shiftStatus')}
                    <select
                      value={shiftForm.active}
                      onChange={(e) =>
                        setShiftForm({
                          ...shiftForm,
                          active: e.target.value,
                        })
                      }
                    >
                      <option value='1'>{t('master.shiftActive')}</option>
                      <option value='0'>{t('master.shiftInactive')}</option>
                    </select>
                  </label>
                )}
                <div className='actions'>
                  <button
                    className='btn'
                    onClick={() => setModal({ type: 'shifts' })}
                  >
                    Kembali
                  </button>
                  <button
                    className='btn btn-primary'
                    disabled={busy || !shiftForm.name.trim()}
                    onClick={() => void saveShift()}
                  >
                    <BusyLabel
                      busy={busy}
                      idle='Simpan'
                      pending='Menyimpan...'
                    />
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'delete-shift' && (
          <div
            className='modal-backdrop'
            onClick={() => setModal({ type: 'shifts' })}
          >
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Menghapus...' />}
              <h3>{t('master.shiftDelete')}</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.item.name}
              </p>
              <p style={{ color: 'var(--muted)' }}>
                {t('master.shiftDeleteHint')}
              </p>
              {error && <div className='error'>{error}</div>}
              <div className='actions'>
                <button
                  className='btn'
                  onClick={() => setModal({ type: 'shifts' })}
                >
                  Batal
                </button>
                <button
                  className='btn btn-danger'
                  disabled={busy}
                  onClick={() => void confirmDeleteShift()}
                >
                  <BusyLabel
                    busy={busy}
                    idle='Ya, hapus'
                    pending='Menghapus...'
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'priorities' && (
          <div className='modal-backdrop master-backdrop' onClick={closeModal}>
            <div
              className='modal master-screen'
              role='dialog'
              aria-modal='true'
              aria-labelledby='master-priorities-title'
              onClick={(e) => e.stopPropagation()}
            >
              {(busy || prioritiesMasterLoading) && <BusyOverlay />}
              <div className='master-head'>
                <h3 id='master-priorities-title'>
                  {t('master.priorityTitle')}
                </h3>
                <p className='master-lead'>{t('master.priorityHint')}</p>
                {error && <div className='error'>{error}</div>}
              </div>
              <div className='master-body'>
                <div className='check-list'>
                  {masterPriorities.length === 0 && (
                    <span style={{ color: 'var(--muted)' }}>
                      {t('master.priorityEmpty')}
                    </span>
                  )}
                  {masterPriorities.map((item) => (
                    <div
                      key={item.id}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        gap: 8,
                        alignItems: 'center',
                        padding: '6px 0',
                        borderBottom: '1px dashed var(--line-dashed)',
                      }}
                    >
                      <div>
                        <strong>{item.code}</strong>
                        <div
                          style={{ color: 'var(--muted)', fontSize: '0.9rem' }}
                        >
                          {item.name}
                          {` · urutan ${item.sort_order}`}
                          {item.active !== '1'
                            ? ` · ${t('master.priorityInactive')}`
                            : ''}
                        </div>
                      </div>
                      <div className='actions' style={{ marginTop: 0 }}>
                        <button
                          className='btn btn-sm btn-edit'
                          type='button'
                          disabled={busy || !canPriorityUpdate}
                          aria-label='Edit'
                          onClick={() => openPriorityEdit(item)}
                        >
                          <EditIcon />
                          <span className='btn-label'>Edit</span>
                        </button>
                        <button
                          className='btn btn-sm btn-danger'
                          type='button'
                          disabled={busy || !canPriorityDelete}
                          aria-label='Hapus'
                          onClick={() =>
                            setModal({ type: 'delete-priority', item })
                          }
                        >
                          <TrashIcon />
                          <span className='btn-label'>Hapus</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
              <div className='master-foot actions'>
                <button className='btn' onClick={closeModal}>
                  <CloseIcon />
                  <span className='btn-label'>Tutup</span>
                </button>
                <button
                  className='btn btn-primary'
                  disabled={busy || !canPriorityCreate}
                  onClick={openPriorityCreate}
                >
                  {t('master.priorityNew')}
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'priority-form' && (
          <div
            className='modal-backdrop'
            onClick={() => setModal({ type: 'priorities' })}
          >
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Menyimpan...' />}
              <h3>
                {modal.mode === 'create'
                  ? t('master.priorityNew')
                  : t('master.priorityEdit')}
              </h3>
              <div className='form'>
                <label>
                  {t('master.priorityCode')}
                  <input
                    value={priorityForm.code}
                    onChange={(e) =>
                      setPriorityForm({
                        ...priorityForm,
                        code: e.target.value.toUpperCase(),
                      })
                    }
                    placeholder='Mis. P4'
                    required
                    disabled={modal.mode === 'edit'}
                  />
                </label>
                <label>
                  {t('master.priorityName')}
                  <input
                    value={priorityForm.name}
                    onChange={(e) =>
                      setPriorityForm({ ...priorityForm, name: e.target.value })
                    }
                    placeholder='Mis. Prioritas 4'
                    required
                  />
                </label>
                <label>
                  {t('master.prioritySort')}
                  <input
                    type='number'
                    min={1}
                    value={priorityForm.sort_order}
                    onChange={(e) =>
                      setPriorityForm({
                        ...priorityForm,
                        sort_order: e.target.value,
                      })
                    }
                  />
                </label>
                {modal.mode === 'edit' && (
                  <label>
                    {t('master.priorityStatus')}
                    <select
                      value={priorityForm.active}
                      onChange={(e) =>
                        setPriorityForm({
                          ...priorityForm,
                          active: e.target.value,
                        })
                      }
                    >
                      <option value='1'>{t('master.priorityActive')}</option>
                      <option value='0'>{t('master.priorityInactive')}</option>
                    </select>
                  </label>
                )}
                <div className='actions'>
                  <button
                    className='btn'
                    onClick={() => setModal({ type: 'priorities' })}
                  >
                    Kembali
                  </button>
                  <button
                    className='btn btn-primary'
                    disabled={
                      busy ||
                      !priorityForm.code.trim() ||
                      !priorityForm.name.trim()
                    }
                    onClick={() => void savePriority()}
                  >
                    <BusyLabel
                      busy={busy}
                      idle='Simpan'
                      pending='Menyimpan...'
                    />
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'delete-priority' && (
          <div
            className='modal-backdrop'
            onClick={() => setModal({ type: 'priorities' })}
          >
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Menghapus...' />}
              <h3>{t('master.priorityDelete')}</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.item.code} — {modal.item.name}
              </p>
              <p style={{ margin: '0 0 16px' }}>
                {t('master.priorityDeleteHint')}
              </p>
              <div className='actions'>
                <button
                  className='btn'
                  onClick={() => setModal({ type: 'priorities' })}
                >
                  Kembali
                </button>
                <button
                  className='btn btn-danger'
                  disabled={busy}
                  onClick={() => void confirmDeletePriority()}
                >
                  <BusyLabel
                    busy={busy}
                    idle='Ya, hapus'
                    pending='Menghapus...'
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'templates' && (
          <div className='modal-backdrop master-backdrop' onClick={closeModal}>
            <div
              className='modal master-screen'
              role='dialog'
              aria-modal='true'
              aria-labelledby='master-templates-title'
              onClick={(e) => e.stopPropagation()}
            >
              {(busy || templatesMasterLoading) && <BusyOverlay />}
              <div className='master-head'>
                <h3 id='master-templates-title'>Master Template</h3>
                <p className='master-lead'>
                  Katalog time frame Component Engine / Non Engine / GOH.
                  Nonaktif menyembunyikan template dari job baru. Hapus di Edit
                  menghapus permanen dari katalog (job lama tetap menyimpan
                  template_id).
                </p>
                {error && <div className='error'>{error}</div>}
                {templateImportMsg && (
                  <p style={{ color: 'var(--green)', marginTop: 0 }}>
                    {templateImportMsg}
                  </p>
                )}
                {(canTemplateRead || canTemplateCreate) && (
                  <details className='master-tools'>
                    <summary>Upload / unduh Excel</summary>
                    <div className='master-tools-body form'>
                      <div
                        className='actions'
                        style={{ marginTop: 10, flexWrap: 'wrap' }}
                      >
                        <button
                          type='button'
                          className='btn btn-primary'
                          disabled={busy || masterTemplates.length === 0}
                          title='Export semua / filter jenis ke Excel'
                          onClick={() =>
                            void downloadTemplatesDataExcel({
                              category: templateCategoryFilter || undefined,
                            })
                          }
                        >
                          Unduh Excel (data)
                        </button>
                        <button
                          type='button'
                          className='btn'
                          disabled={busy}
                          title='File kosong untuk mass upload'
                          onClick={() => void downloadTemplateUploadExcel()}
                        >
                          Unduh blank upload
                        </button>
                      </div>
                      {canTemplateCreate && (
                        <label>
                          Mass upload Excel (.xlsx)
                          <input
                            type='file'
                            accept='.xlsx,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
                            disabled={busy}
                            onChange={(e) => {
                              const file = e.target.files?.[0];
                              e.target.value = '';
                              if (file) importTemplatesFile(file);
                            }}
                          />
                        </label>
                      )}
                    </div>
                  </details>
                )}
                <div
                  className='panel-search-row'
                  style={{ justifyContent: 'stretch', flexWrap: 'wrap' }}
                >
                  <select
                    className='master-filter-select'
                    value={templateCategoryFilter}
                    onChange={(e) =>
                      setTemplateCategoryFilter(
                        e.target.value as '' | JobTemplateCategory
                      )
                    }
                    aria-label='Filter jenis komponen'
                  >
                    <option value=''>Semua jenis</option>
                    <option value='engine'>Component Engine</option>
                    <option value='non_engine'>
                      Component Non Engine (Transmisi)
                    </option>
                    <option value='goh'>GOH</option>
                  </select>
                  <div className='search-pair'>
                    <input
                      className='panel-search'
                      style={{ maxWidth: 'none', flex: 1 }}
                      type='search'
                      value={templateDraft}
                      onChange={(e) => {
                        const v = e.target.value;
                        setTemplateDraft(v);
                        if (!v.trim()) clearTemplateSearch();
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          applyTemplateSearch();
                        }
                      }}
                      placeholder='Cari nama atau id template...'
                      aria-label='Cari template'
                      autoFocus
                    />
                    <button
                      type='button'
                      className='btn'
                      aria-label='Cari'
                      onClick={applyTemplateSearch}
                    >
                      <SearchIcon />
                    </button>
                  </div>
                  {(templateQuery || templateCategoryFilter) && (
                    <button
                      type='button'
                      className='btn'
                      onClick={() => {
                        clearTemplateSearch();
                        setTemplateCategoryFilter('');
                      }}
                    >
                      Reset
                    </button>
                  )}
                </div>
              </div>
              <div className='master-body'>
                <div className='check-list'>
                  {masterTemplates.length === 0 && (
                    <span style={{ color: 'var(--muted)' }}>
                      Belum ada template.
                    </span>
                  )}
                  {masterTemplates.length > 0 &&
                    filteredMasterTemplates.length === 0 && (
                      <span style={{ color: 'var(--muted)' }}>
                        Tidak ada template yang cocok.
                      </span>
                    )}
                  {pagedMasterTemplates.map((tpl) => (
                    <div
                      key={tpl.id}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        gap: 8,
                        alignItems: 'center',
                        padding: '6px 0',
                        borderBottom: '1px dashed var(--line-dashed)',
                      }}
                    >
                      <div>
                        <strong>{tpl.name}</strong>
                        <div
                          style={{ color: 'var(--muted)', fontSize: '0.9rem' }}
                        >
                          {jobTemplateCategoryLabel(tpl.category)}
                          {' · '}
                          {tpl.steps.length} step ·{' '}
                          {formatStdLabel(tpl.std_minutes)}
                          {tpl.active !== '1' ? ' · nonaktif' : ''}
                        </div>
                      </div>
                      <div
                        className='actions'
                        style={{ marginTop: 0, flexWrap: 'wrap' }}
                      >
                        <button
                          type='button'
                          className='btn btn-sm'
                          disabled={busy}
                          title='Unduh Excel data template ini'
                          aria-label='Excel'
                          onClick={() =>
                            void downloadTemplatesDataExcel({ id: tpl.id })
                          }
                        >
                          <ExportIcon />
                          <span className='btn-label'>Excel</span>
                        </button>
                        <button
                          className='btn btn-sm btn-edit'
                          type='button'
                          disabled={busy || !canTemplateUpdate}
                          aria-label='Edit'
                          onClick={() => openTemplateEdit(tpl)}
                        >
                          <EditIcon />
                          <span className='btn-label'>Edit</span>
                        </button>
                        <button
                          className='btn btn-sm btn-danger'
                          type='button'
                          disabled={
                            busy || !canTemplateDelete || tpl.active === '0'
                          }
                          aria-label='Nonaktif'
                          onClick={() =>
                            setModal({
                              type: 'delete-template',
                              template: tpl,
                              permanent: false,
                            })
                          }
                        >
                          <TrashIcon />
                          <span className='btn-label'>Nonaktif</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
                {filteredMasterTemplates.length > MASTER_PAGE_SIZE && (
                  <Pager
                    page={templateMasterPageSafe}
                    totalPages={templateMasterTotalPages}
                    onChange={setTemplateMasterPage}
                  />
                )}
              </div>
              <div className='master-foot actions'>
                <button className='btn' onClick={closeModal}>
                  <CloseIcon />
                  <span className='btn-label'>Tutup</span>
                </button>
                <button
                  className='btn btn-primary'
                  disabled={busy || !canTemplateCreate}
                  onClick={openTemplateCreate}
                >
                  + Template baru
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'template-form' && (
          <div
            className='modal-backdrop'
            onClick={() => setModal({ type: 'templates' })}
          >
            <div
              className='modal modal-template-form'
              onClick={(e) => e.stopPropagation()}
            >
              {busy && <BusyOverlay label='Menyimpan...' />}
              <div className='modal-header'>
                <h3>
                  {modal.mode === 'create' ? 'Template baru' : 'Edit template'}
                </h3>
                {modal.mode === 'edit' &&
                  modal.template &&
                  canTemplateDelete && (
                    <div className='modal-header-actions'>
                      <button
                        type='button'
                        className='btn btn-sm btn-danger'
                        disabled={busy}
                        aria-label='Hapus'
                        onClick={() =>
                          setModal({
                            type: 'delete-template',
                            template: modal.template!,
                            permanent: true,
                          })
                        }
                      >
                        <TrashIcon />
                        <span className='btn-label'>Hapus</span>
                      </button>
                    </div>
                  )}
              </div>
              <div className='modal-body'>
                {error && <div className='error'>{error}</div>}
                <div className='form'>
                  <label>
                    Jenis Template
                    <select
                      value={templateForm.category}
                      onChange={(e) =>
                        setTemplateForm({
                          ...templateForm,
                          category: e.target.value as JobTemplateCategory,
                        })
                      }
                    >
                      <option value='engine'>Component Engine</option>
                      <option value='non_engine'>
                        Component Non Engine (Transmisi)
                      </option>
                      <option value='goh'>GOH</option>
                    </select>
                  </label>
                  <label>
                    Nama komponen
                    <input
                      value={templateForm.name}
                      onChange={(e) =>
                        setTemplateForm({
                          ...templateForm,
                          name: e.target.value,
                        })
                      }
                      placeholder='Mis. Engine 3306'
                      required
                    />
                  </label>
                  {modal.mode === 'edit' && (
                    <label>
                      Status
                      <select
                        value={templateForm.active}
                        onChange={(e) =>
                          setTemplateForm({
                            ...templateForm,
                            active: e.target.value,
                          })
                        }
                      >
                        <option value='1'>aktif</option>
                        <option value='0'>nonaktif</option>
                      </select>
                    </label>
                  )}
                  {modal.mode === 'create' && (
                    <label>
                      Salin langkah dari
                      <select
                        value={templateCloneId}
                        onChange={(e) => applyTemplateClone(e.target.value)}
                        disabled={busy}
                      >
                        <option value=''>— Kosong / manual —</option>
                        {masterTemplates
                          .filter((t) => t.active === '1')
                          .map((t) => (
                            <option key={t.id} value={t.id}>
                              {t.name} ({t.steps.length} step)
                            </option>
                          ))}
                      </select>
                    </label>
                  )}
                  <p className='template-form-meta'>
                    Total estimasi:{' '}
                    <strong>{formatStdLabel(templateFormStdMinutes)}</strong>
                    {' · '}
                    {templateForm.steps.length} step
                  </p>
                  <div className='template-step-table'>
                    <div className='template-step-head' aria-hidden='true'>
                      <span>Phase</span>
                      <span>Nama step</span>
                      <span>No</span>
                      <span>MP</span>
                      <span>Mnt</span>
                      <span />
                    </div>
                    {templateForm.steps.map((step, index) => (
                      <div
                        key={step.id || `new-${index}`}
                        className='template-step-row'
                      >
                        <input
                          aria-label={`Phase ${index + 1}`}
                          value={step.phase}
                          onChange={(e) => {
                            const steps = [...templateForm.steps];
                            steps[index] = { ...step, phase: e.target.value };
                            setTemplateForm({ ...templateForm, steps });
                          }}
                          placeholder='Receive'
                        />
                        <input
                          aria-label={`Nama step ${index + 1}`}
                          value={step.name}
                          onChange={(e) => {
                            const steps = [...templateForm.steps];
                            steps[index] = { ...step, name: e.target.value };
                            setTemplateForm({ ...templateForm, steps });
                          }}
                          placeholder='Unpacking'
                          required
                        />
                        <input
                          className='template-step-num'
                          aria-label={`Urutan ${index + 1}`}
                          type='number'
                          min={1}
                          value={step.order}
                          onChange={(e) => {
                            const steps = [...templateForm.steps];
                            steps[index] = {
                              ...step,
                              order: Number(e.target.value) || index + 1,
                            };
                            setTemplateForm({ ...templateForm, steps });
                          }}
                        />
                        <input
                          className='template-step-num'
                          aria-label={`Man power ${index + 1}`}
                          type='number'
                          min={0}
                          step={0.5}
                          value={step.man_power}
                          onChange={(e) => {
                            const steps = [...templateForm.steps];
                            steps[index] = {
                              ...step,
                              man_power: Number(e.target.value) || 0,
                            };
                            setTemplateForm({ ...templateForm, steps });
                          }}
                        />
                        <input
                          className='template-step-num'
                          aria-label={`Menit ${index + 1}`}
                          type='number'
                          min={0}
                          value={step.std_minutes}
                          onChange={(e) => {
                            const steps = [...templateForm.steps];
                            steps[index] = {
                              ...step,
                              std_minutes: Number(e.target.value) || 0,
                            };
                            setTemplateForm({ ...templateForm, steps });
                          }}
                        />
                        <button
                          type='button'
                          className='btn btn-danger template-step-remove'
                          disabled={templateForm.steps.length <= 1}
                          aria-label={`Hapus step ${index + 1}`}
                          onClick={() => {
                            const steps = templateForm.steps
                              .filter((_, i) => i !== index)
                              .map((s, i) => ({ ...s, order: i + 1 }));
                            setTemplateForm({ ...templateForm, steps });
                          }}
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
              <div className='template-form-footer'>
                <button
                  type='button'
                  className='btn template-step-add'
                  onClick={() =>
                    setTemplateForm({
                      ...templateForm,
                      steps: [
                        ...templateForm.steps,
                        {
                          phase: '',
                          name: '',
                          order: templateForm.steps.length + 1,
                          man_power: 1,
                          std_minutes: 60,
                        },
                      ],
                    })
                  }
                >
                  + Tambah step
                </button>
                <div className='actions'>
                  <button
                    className='btn'
                    onClick={() => setModal({ type: 'templates' })}
                  >
                    Batal
                  </button>
                  <button
                    className='btn btn-primary'
                    disabled={
                      busy ||
                      !templateForm.name.trim() ||
                      templateForm.steps.every((s) => !s.name.trim())
                    }
                    onClick={saveTemplate}
                  >
                    <BusyLabel
                      busy={busy}
                      idle='Simpan'
                      pending='Menyimpan...'
                    />
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'delete-template' && (
          <div
            className='modal-backdrop'
            onClick={() =>
              modal.permanent
                ? setModal({
                    type: 'template-form',
                    mode: 'edit',
                    template: modal.template,
                  })
                : setModal({ type: 'templates' })
            }
          >
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && (
                <BusyOverlay
                  label={modal.permanent ? 'Menghapus...' : 'Menonaktifkan...'}
                />
              )}
              <h3>
                {modal.permanent ? 'Hapus template' : 'Nonaktifkan template'}
              </h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.template.name}
              </p>
              {modal.permanent ? (
                <p style={{ margin: '0 0 16px' }}>
                  Template akan dihapus permanen dari katalog. Job yang sudah
                  memakai template ini tidak berubah, tetapi template tidak bisa
                  dipilih lagi untuk job baru.
                </p>
              ) : (
                <p style={{ margin: '0 0 16px' }}>
                  Template akan disembunyikan dari pilihan buat job baru. Job
                  yang sudah memakai template ini tidak berubah. Aktifkan lagi
                  lewat Edit jika perlu.
                </p>
              )}
              <div className='actions'>
                <button
                  className='btn'
                  onClick={() =>
                    modal.permanent
                      ? setModal({
                          type: 'template-form',
                          mode: 'edit',
                          template: modal.template,
                        })
                      : setModal({ type: 'templates' })
                  }
                >
                  Kembali
                </button>
                <button
                  className='btn btn-danger'
                  disabled={busy}
                  onClick={confirmDeleteTemplate}
                >
                  <BusyLabel
                    busy={busy}
                    idle={modal.permanent ? 'Ya, hapus' : 'Ya, nonaktifkan'}
                    pending={
                      modal.permanent ? 'Menghapus...' : 'Menonaktifkan...'
                    }
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'template-import-preview' && (
          <div className='modal-backdrop import-preview-backdrop'>
            <div
              className='modal import-preview-screen'
              role='dialog'
              aria-modal='true'
              aria-labelledby='template-import-preview-title'
            >
              {busy && <BusyOverlay label='Mengimpor...' />}
              <div className='import-preview-head'>
                <h3 id='template-import-preview-title'>
                  Review import template
                </h3>
                <p className='import-preview-lead'>
                  Centang baris OK yang ingin dimasukkan ke katalog. Baris error
                  tidak bisa dipilih.
                </p>
                {error && <div className='error'>{error}</div>}
                <div className='import-preview-summary'>
                  <span className='import-preview-ok'>OK: {modal.okCount}</span>
                  <span className='import-preview-err'>
                    Error: {modal.errorCount}
                  </span>
                  <span>
                    Dipilih:{' '}
                    {
                      modal.rows.filter((r) => r.ok && modal.selected[r.row])
                        .length
                    }
                  </span>
                </div>
                <div className='import-preview-toolbar'>
                  <label className='import-preview-select-all'>
                    <input
                      type='checkbox'
                      checked={
                        modal.okCount > 0 &&
                        modal.rows
                          .filter((r) => r.ok)
                          .every((r) => modal.selected[r.row])
                      }
                      disabled={modal.okCount === 0 || busy}
                      onChange={(e) => {
                        const next: Record<number, boolean> = {
                          ...modal.selected,
                        };
                        for (const r of modal.rows) {
                          if (r.ok) next[r.row] = e.target.checked;
                        }
                        setModal({ ...modal, selected: next });
                      }}
                    />
                    Pilih semua OK
                  </label>
                </div>
              </div>
              <div className='import-preview-table-wrap'>
                <table className='import-preview-table'>
                  <thead>
                    <tr>
                      <th style={{ width: 36 }}></th>
                      <th>Baris</th>
                      <th>Status</th>
                      <th>Aksi</th>
                      <th>Id</th>
                      <th>Jenis</th>
                      <th>Nama</th>
                      <th>Step</th>
                      <th>Keterangan</th>
                    </tr>
                  </thead>
                  <tbody>
                    {modal.rows.length === 0 && (
                      <tr>
                        <td colSpan={9} style={{ color: 'var(--muted)' }}>
                          Tidak ada baris data di file.
                        </td>
                      </tr>
                    )}
                    {modal.rows.map((r) => (
                      <tr
                        key={r.row}
                        className={r.ok ? 'import-row-ok' : 'import-row-err'}
                      >
                        <td>
                          <input
                            type='checkbox'
                            disabled={!r.ok || busy}
                            checked={Boolean(r.ok && modal.selected[r.row])}
                            onChange={(e) => {
                              setModal({
                                ...modal,
                                selected: {
                                  ...modal.selected,
                                  [r.row]: e.target.checked,
                                },
                              });
                            }}
                            aria-label={`Pilih baris ${r.sheet} ${r.excelRow}`}
                          />
                        </td>
                        <td>
                          {r.sheet} {r.excelRow}
                        </td>
                        <td>
                          <span
                            className={
                              r.ok ? 'badge badge-ok' : 'badge badge-err'
                            }
                          >
                            {r.ok ? 'OK' : 'Error'}
                          </span>
                        </td>
                        <td>
                          {r.ok
                            ? r.action === 'update'
                              ? 'Update'
                              : 'Baru'
                            : '—'}
                        </td>
                        <td>{r.id || '—'}</td>
                        <td>
                          {r.category === 'engine'
                            ? 'Engine'
                            : r.category === 'non_engine'
                            ? 'Non Engine'
                            : r.category === 'goh'
                            ? 'GOH'
                            : r.category || '—'}
                        </td>
                        <td>{r.name || '—'}</td>
                        <td>{r.stepCount}</td>
                        <td className='import-preview-note'>
                          {r.error || (r.ok ? 'Siap diimpor' : '')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className='import-preview-foot actions'>
                <button
                  className='btn'
                  disabled={busy}
                  onClick={() => {
                    setError('');
                    setModal({ type: 'templates' });
                  }}
                >
                  Batal
                </button>
                <button
                  className='btn btn-primary'
                  disabled={
                    busy ||
                    !modal.rows.some((r) => r.ok && modal.selected[r.row])
                  }
                  onClick={() => void commitTemplateImportPreview()}
                >
                  Impor terpilih
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'techs' && (
          <div className='modal-backdrop master-backdrop' onClick={closeModal}>
            <div
              className='modal master-screen'
              role='dialog'
              aria-modal='true'
              aria-labelledby='master-techs-title'
              onClick={(e) => e.stopPropagation()}
            >
              {busy && <BusyOverlay />}
              <div className='master-head'>
                <h3 id='master-techs-title'>Master Teknisi</h3>
                <p className='master-lead'>
                  Kelola data teknisi (nama, SN, telepon, status). Sync Meals
                  Request (available/offline) ada di{' '}
                  <strong>Daftar Hadir</strong>.
                </p>
                {error && <div className='error'>{error}</div>}
                {techImportMsg && (
                  <p style={{ color: 'var(--green)', marginTop: 0 }}>
                    {techImportMsg}
                  </p>
                )}
                {(canTechRead || canTechCreate) && (
                  <details className='master-tools'>
                    <summary>Upload / unduh Excel</summary>
                    <div className='master-tools-body form'>
                      <div
                        className='actions'
                        style={{ marginTop: 10, flexWrap: 'wrap' }}
                      >
                        {canTechRead && (
                          <button
                            type='button'
                            className='btn btn-primary'
                            disabled={busy || masterTechTotal === 0}
                            title={
                              masterTechQuery.trim()
                                ? 'Export hasil pencarian ke Excel'
                                : 'Export semua data teknisi ke Excel'
                            }
                            onClick={() => void downloadTechniciansDataExcel()}
                          >
                            <ExportIcon />
                            <span className='btn-label'>
                              Unduh Excel (data)
                            </span>
                          </button>
                        )}
                        {canTechCreate && (
                          <a
                            className='btn'
                            href='/api/technicians/template'
                            download='template-upload-teknisi.xlsx'
                          >
                            Unduh template Excel
                          </a>
                        )}
                      </div>
                      {canTechCreate && (
                        <label>
                          Mass upload Excel (.xlsx)
                          <input
                            type='file'
                            accept='.xlsx,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
                            disabled={busy}
                            onChange={(e) => {
                              const file = e.target.files?.[0];
                              e.target.value = '';
                              if (file) importTechniciansFile(file);
                            }}
                          />
                        </label>
                      )}
                    </div>
                  </details>
                )}
                <div
                  className='panel-search-row'
                  style={{ justifyContent: 'stretch' }}
                >
                  <div className='search-pair'>
                    <input
                      className='panel-search'
                      style={{ maxWidth: 'none' }}
                      type='search'
                      value={masterTechDraft}
                      onChange={(e) => {
                        const v = e.target.value;
                        setMasterTechDraft(v);
                        if (!v.trim()) clearMasterTechSearch();
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          applyMasterTechSearch();
                        }
                      }}
                      placeholder='Cari nama, SN, telepon, atau shift...'
                      aria-label='Cari teknisi'
                      autoFocus
                    />
                    <button
                      type='button'
                      className='btn'
                      aria-label='Cari'
                      onClick={applyMasterTechSearch}
                    >
                      <SearchIcon />
                    </button>
                  </div>
                  {masterTechQuery && (
                    <button
                      type='button'
                      className='btn'
                      onClick={clearMasterTechSearch}
                    >
                      Reset
                    </button>
                  )}
                </div>
              </div>
              <div className='master-body'>
                <div className='check-list'>
                  {masterTechTotal === 0 && !masterTechListQuery.isLoading && (
                    <span style={{ color: 'var(--muted)' }}>
                      Belum ada teknisi.
                    </span>
                  )}
                  {masterTechTotal > 0 &&
                    pagedMasterTechs.length === 0 &&
                    !masterTechListQuery.isLoading && (
                      <span style={{ color: 'var(--muted)' }}>
                        Tidak ada teknisi yang cocok.
                      </span>
                    )}
                  {pagedMasterTechs.map((tech) => (
                    <div
                      key={tech.id}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        gap: 8,
                        alignItems: 'center',
                        padding: '6px 0',
                        borderBottom: '1px dashed var(--line-dashed)',
                      }}
                    >
                      <div>
                        <strong>{tech.name}</strong>
                        <div
                          style={{ color: 'var(--muted)', fontSize: '0.9rem' }}
                        >
                          Pernr: {tech.sn}
                          {tech.badge_id ? ` · Badge: ${tech.badge_id}` : ''}
                          {tech.email ? ` · ${tech.email}` : ''}
                          {tech.phone ? ` · ${tech.phone}` : ''}
                          {tech.superior_user_name
                            ? ` · Superior: ${tech.superior_user_name}`
                            : ''}
                          {tech.shift_name
                            ? ` · Shift: ${tech.shift_name}`
                            : ''}
                          {` · ${tech.status}`}
                          {tech.user_id
                            ? ` · ${t('tech.loginReady', {
                                username: tech.sn,
                              })}`
                            : ` · ${t('tech.loginMissing')}`}
                        </div>
                      </div>
                      <div className='actions' style={{ marginTop: 0 }}>
                        <button
                          className='btn btn-sm btn-edit'
                          type='button'
                          disabled={busy || !canTechUpdate}
                          aria-label='Edit'
                          onClick={() => openTechEdit(tech)}
                        >
                          <EditIcon />
                          <span className='btn-label'>Edit</span>
                        </button>
                        <button
                          className='btn btn-sm btn-danger'
                          type='button'
                          disabled={
                            busy || !canTechDelete || tech.status === 'busy'
                          }
                          aria-label='Hapus'
                          onClick={() =>
                            setModal({ type: 'delete-tech', tech })
                          }
                        >
                          <TrashIcon />
                          <span className='btn-label'>Hapus</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
                {masterTechTotalPages > 1 && (
                  <Pager
                    page={masterTechPageSafe}
                    totalPages={masterTechTotalPages}
                    onChange={setMasterTechPage}
                  />
                )}
              </div>
              <div className='master-foot actions'>
                <button className='btn' onClick={closeModal}>
                  <CloseIcon />
                  <span className='btn-label'>Tutup</span>
                </button>
                <button
                  className='btn btn-primary'
                  disabled={busy || !canTechCreate}
                  onClick={openTechCreate}
                >
                  + Teknisi baru
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'tech-import-preview' && (
          <div className='modal-backdrop import-preview-backdrop'>
            <div
              className='modal import-preview-screen'
              role='dialog'
              aria-modal='true'
              aria-labelledby='tech-import-preview-title'
            >
              {busy && <BusyOverlay label='Mengimpor...' />}
              <div className='import-preview-head'>
                <h3 id='tech-import-preview-title'>Review import teknisi</h3>
                <p className='import-preview-lead'>
                  Centang baris OK yang ingin dimasukkan. Baris error tidak bisa
                  dipilih.
                </p>
                {error && <div className='error'>{error}</div>}
                <div className='import-preview-summary'>
                  <span className='import-preview-ok'>OK: {modal.okCount}</span>
                  <span className='import-preview-err'>
                    Error: {modal.errorCount}
                  </span>
                  <span>
                    Dipilih:{' '}
                    {
                      modal.rows.filter((r) => r.ok && modal.selected[r.row])
                        .length
                    }
                  </span>
                </div>
                <div className='import-preview-toolbar'>
                  <label className='import-preview-select-all'>
                    <input
                      type='checkbox'
                      checked={
                        modal.okCount > 0 &&
                        modal.rows
                          .filter((r) => r.ok)
                          .every((r) => modal.selected[r.row])
                      }
                      disabled={modal.okCount === 0 || busy}
                      onChange={(e) => {
                        const next: Record<number, boolean> = {
                          ...modal.selected,
                        };
                        for (const r of modal.rows) {
                          if (r.ok) next[r.row] = e.target.checked;
                        }
                        setModal({ ...modal, selected: next });
                      }}
                    />
                    Pilih semua OK
                  </label>
                </div>
              </div>
              <div className='import-preview-table-wrap'>
                <table className='import-preview-table'>
                  <thead>
                    <tr>
                      <th style={{ width: 36 }}></th>
                      <th>Baris</th>
                      <th>Status</th>
                      <th>Aksi</th>
                      <th>Nama</th>
                      <th>SN</th>
                      <th>Badge</th>
                      <th>Email</th>
                      <th>Telepon</th>
                      <th>Shift</th>
                      <th>Keterangan</th>
                    </tr>
                  </thead>
                  <tbody>
                    {modal.rows.length === 0 && (
                      <tr>
                        <td colSpan={11} style={{ color: 'var(--muted)' }}>
                          Tidak ada baris data di file.
                        </td>
                      </tr>
                    )}
                    {modal.rows.map((r) => (
                      <tr
                        key={r.row}
                        className={r.ok ? 'import-row-ok' : 'import-row-err'}
                      >
                        <td>
                          <input
                            type='checkbox'
                            disabled={!r.ok || busy}
                            checked={Boolean(r.ok && modal.selected[r.row])}
                            onChange={(e) => {
                              setModal({
                                ...modal,
                                selected: {
                                  ...modal.selected,
                                  [r.row]: e.target.checked,
                                },
                              });
                            }}
                            aria-label={`Pilih baris ${r.row}`}
                          />
                        </td>
                        <td>{r.row}</td>
                        <td>
                          <span
                            className={
                              r.ok ? 'badge badge-ok' : 'badge badge-err'
                            }
                          >
                            {r.ok ? 'OK' : 'Error'}
                          </span>
                        </td>
                        <td>
                          {r.ok
                            ? r.action === 'update'
                              ? 'Update'
                              : 'Baru'
                            : '—'}
                        </td>
                        <td>{r.name || '—'}</td>
                        <td>{r.sn || '—'}</td>
                        <td>{r.badge_id || '—'}</td>
                        <td>{r.email || '—'}</td>
                        <td>{r.phone || '—'}</td>
                        <td>{r.shift_name || '—'}</td>
                        <td className='import-preview-note'>
                          {r.error || (r.ok ? 'Siap diimpor' : '')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className='import-preview-foot actions'>
                <button
                  className='btn'
                  disabled={busy}
                  onClick={() => {
                    setError('');
                    setModal({ type: 'techs' });
                  }}
                >
                  Batal
                </button>
                <button
                  className='btn btn-primary'
                  disabled={
                    busy ||
                    !modal.rows.some((r) => r.ok && modal.selected[r.row])
                  }
                  onClick={() => void commitTechnicianImportPreview()}
                >
                  Impor terpilih
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'tech-form' && (
          <div
            className='modal-backdrop'
            onClick={() => setModal({ type: 'techs' })}
          >
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Menyimpan...' />}
              <h3>
                {modal.mode === 'create' ? 'Teknisi baru' : 'Edit teknisi'}
              </h3>
              {error && <div className='error'>{error}</div>}
              <div className='form'>
                {modal.mode === 'create' ? (
                  <>
                    <label>
                      Nama *
                      <SearchableSelect
                        value={techForm.user_id}
                        required
                        disabled={technicianCandidatesLoading}
                        placeholder={
                          technicianCandidatesLoading
                            ? 'Memuat user teknisi...'
                            : t('tech.pickUser')
                        }
                        emptyMessage={t('tech.pickUserEmpty')}
                        aria-label='Nama'
                        options={technicianUserCandidates.map((u) => ({
                          value: u.id,
                          label: `${u.name || u.username}${
                            u.name && u.username && u.name !== u.username
                              ? ` — ${u.username}`
                              : ''
                          }${u.shift_name ? ` · ${u.shift_name}` : ''}${
                            u.already_linked
                              ? ` · ${t('tech.pickUserLinkedSuffix')}`
                              : ''
                          }`,
                          searchText: `${u.name} ${u.username} ${u.email} ${
                            u.phone
                          } ${u.shift_name || ''}`,
                        }))}
                        onChange={applyTechnicianUserCandidate}
                      />
                    </label>
                    <p className='field-hint' style={{ marginTop: 0 }}>
                      {t('tech.createFromUserHint')}
                    </p>
                    {technicianCandidatesError && (
                      <div className='error'>
                        {technicianCandidatesError instanceof Error
                          ? technicianCandidatesError.message
                          : 'Gagal memuat daftar user teknisi'}
                      </div>
                    )}
                    {!technicianCandidatesLoading &&
                      technicianCandidatesAvailable === 0 &&
                      technicianUserCandidates.length > 0 && (
                        <p className='field-hint' style={{ marginTop: 0 }}>
                          {t('tech.pickUserAllLinked')}
                        </p>
                      )}
                  </>
                ) : (
                  <label>
                    Nama *
                    <input
                      value={techForm.name}
                      onChange={(e) =>
                        setTechForm({ ...techForm, name: e.target.value })
                      }
                      required
                    />
                  </label>
                )}
                <label>
                  SN / Pernr *
                  <input
                    value={techForm.sn}
                    onChange={(e) =>
                      setTechForm({ ...techForm, sn: e.target.value })
                    }
                    readOnly={modal.mode === 'create'}
                    disabled={modal.mode === 'create'}
                    required
                  />
                </label>
                {modal.mode === 'edit' && (
                  <p className='field-hint' style={{ marginTop: 0 }}>
                    {t('tech.loginHint')}
                  </p>
                )}
                <label>
                  No. ID Badge *
                  <input
                    value={techForm.badge_id}
                    onChange={(e) =>
                      setTechForm({ ...techForm, badge_id: e.target.value })
                    }
                    required
                  />
                </label>
                <label>
                  Email *
                  <input
                    type='email'
                    value={techForm.email}
                    onChange={(e) =>
                      setTechForm({ ...techForm, email: e.target.value })
                    }
                    readOnly={modal.mode === 'create'}
                    disabled={modal.mode === 'create'}
                    required
                  />
                </label>
                <label>
                  Telepon *
                  <input
                    value={techForm.phone}
                    onChange={(e) =>
                      setTechForm({ ...techForm, phone: e.target.value })
                    }
                    readOnly={modal.mode === 'create'}
                    disabled={modal.mode === 'create'}
                    required
                  />
                </label>
                {modal.mode === 'create' && (
                  <label>
                    {t('master.userShift')}
                    <input
                      value={techForm.shift_name || '—'}
                      disabled
                      readOnly
                    />
                  </label>
                )}
                <label>
                  Superior
                  <SearchableSelect
                    value={techForm.superior_user_id}
                    disabled={foremenLoading}
                    placeholder={
                      foremenLoading
                        ? 'Memuat daftar foreman...'
                        : 'Pilih foreman (opsional)'
                    }
                    emptyMessage='Tidak ada foreman yang cocok'
                    aria-label='Superior'
                    options={[
                      ...foremanPicker.map((u) => ({
                        value: u.id,
                        label: `${u.name || u.username}${
                          u.name && u.username && u.name !== u.username
                            ? ` — ${u.username}`
                            : ''
                        }`,
                        searchText: `${u.name} ${u.username}`,
                      })),
                      ...(techForm.superior_user_id &&
                      !foremanPicker.some(
                        (u) => u.id === techForm.superior_user_id
                      ) &&
                      modal.tech?.superior_user_id === techForm.superior_user_id
                        ? [
                            {
                              value: techForm.superior_user_id,
                              label:
                                modal.tech.superior_user_name ||
                                techForm.superior_user_id,
                              searchText: modal.tech.superior_user_name || '',
                            },
                          ]
                        : []),
                    ]}
                    onChange={(next) =>
                      setTechForm({ ...techForm, superior_user_id: next })
                    }
                  />
                </label>
                {modal.mode === 'edit' && (
                  <label>
                    {t('master.userShift')}
                    <input
                      value={modal.tech?.shift_name || '—'}
                      disabled
                      readOnly
                    />
                  </label>
                )}
                {modal.tech?.status === 'busy' ? (
                  <p
                    style={{
                      color: 'var(--muted)',
                      fontSize: '0.85rem',
                      margin: 0,
                    }}
                  >
                    Status: busy — tidak bisa diubah sampai job selesai.
                  </p>
                ) : (
                  <label>
                    Status *
                    <select
                      value={techForm.status}
                      onChange={(e) =>
                        setTechForm({
                          ...techForm,
                          status: e.target.value as Exclude<
                            TechnicianStatus,
                            'busy'
                          >,
                        })
                      }
                      required
                    >
                      <option value='available'>available</option>
                      <option value='offline'>offline</option>
                    </select>
                  </label>
                )}
                <div className='actions'>
                  <button
                    className='btn'
                    onClick={() => setModal({ type: 'techs' })}
                  >
                    Kembali
                  </button>
                  <button
                    className='btn btn-primary'
                    disabled={busy || !techFormValid}
                    onClick={saveTech}
                  >
                    <BusyLabel
                      busy={busy}
                      idle='Simpan'
                      pending='Menyimpan...'
                    />
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'delete-tech' && (
          <div
            className='modal-backdrop'
            onClick={() => setModal({ type: 'techs' })}
          >
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Menghapus...' />}
              <h3>Hapus teknisi</h3>
              {error && <div className='error'>{error}</div>}
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.tech.name} — {modal.tech.sn}
              </p>
              <p style={{ margin: '0 0 16px' }}>
                Hapus teknisi ini permanen? Jika masih terpasang di job aktif,
                penghapusan akan ditolak.
              </p>
              <div className='actions'>
                <button
                  className='btn'
                  onClick={() => setModal({ type: 'techs' })}
                >
                  Kembali
                </button>
                <button
                  className='btn btn-danger'
                  disabled={busy}
                  onClick={confirmDeleteTech}
                >
                  <BusyLabel
                    busy={busy}
                    idle='Ya, hapus'
                    pending='Menghapus...'
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'users' && (
          <div className='modal-backdrop master-backdrop' onClick={closeModal}>
            <div
              className='modal master-screen'
              role='dialog'
              aria-modal='true'
              aria-labelledby='master-users-title'
              onClick={(e) => e.stopPropagation()}
            >
              {(busy || usersLoading) && <BusyOverlay />}
              <div className='master-head'>
                <h3 id='master-users-title'>Master User</h3>
                {error && <div className='error'>{error}</div>}
                {userImportMsg && (
                  <p style={{ color: 'var(--green)', marginTop: 0 }}>
                    {userImportMsg}
                  </p>
                )}
                {(canUserRead || canUserCreate) && (
                  <details className='master-tools'>
                    <summary>Upload / unduh Excel</summary>
                    <div className='master-tools-body form'>
                      <div
                        className='actions'
                        style={{ marginTop: 10, flexWrap: 'wrap' }}
                      >
                        {canUserRead && (
                          <button
                            type='button'
                            className='btn btn-primary'
                            disabled={busy || appUsers.length === 0}
                            title={
                              masterUserQuery.trim()
                                ? 'Export hasil pencarian ke Excel'
                                : 'Export semua data user ke Excel'
                            }
                            onClick={() => void downloadUsersDataExcel()}
                          >
                            <ExportIcon />
                            <span className='btn-label'>
                              Unduh Excel (data)
                            </span>
                          </button>
                        )}
                        {canUserCreate && (
                          <a
                            className='btn'
                            href='/api/users/template'
                            download='template-upload-user.xlsx'
                          >
                            Unduh template Excel
                          </a>
                        )}
                      </div>
                      {canUserCreate && (
                        <label>
                          Mass upload Excel (.xlsx)
                          <input
                            type='file'
                            accept='.xlsx,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
                            disabled={busy}
                            onChange={(e) => {
                              const file = e.target.files?.[0];
                              e.target.value = '';
                              if (file) importUsersFile(file);
                            }}
                          />
                        </label>
                      )}
                    </div>
                  </details>
                )}
                <div
                  className='panel-search-row'
                  style={{ justifyContent: 'stretch' }}
                >
                  <div className='search-pair'>
                    <input
                      className='panel-search'
                      style={{ maxWidth: 'none' }}
                      type='search'
                      value={masterUserDraft}
                      onChange={(e) => {
                        const v = e.target.value;
                        setMasterUserDraft(v);
                        if (!v.trim()) clearMasterUserSearch();
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          applyMasterUserSearch();
                        }
                      }}
                      placeholder='Cari username, nama, email, atau telp...'
                      aria-label='Cari user'
                      autoFocus
                    />
                    <button
                      type='button'
                      className='btn'
                      aria-label='Cari'
                      onClick={applyMasterUserSearch}
                    >
                      <SearchIcon />
                    </button>
                  </div>
                  {masterUserQuery && (
                    <button
                      type='button'
                      className='btn'
                      onClick={clearMasterUserSearch}
                    >
                      Reset
                    </button>
                  )}
                </div>
              </div>
              <div className='master-body'>
                <div className='check-list'>
                  {appUsers.length === 0 && (
                    <span style={{ color: 'var(--muted)' }}>
                      Belum ada user.
                    </span>
                  )}
                  {appUsers.length > 0 && filteredMasterUsers.length === 0 && (
                    <span style={{ color: 'var(--muted)' }}>
                      Tidak ada user yang cocok.
                    </span>
                  )}
                  {pagedMasterUsers.map((u) => (
                    <div
                      key={u.id}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        gap: 8,
                        alignItems: 'center',
                        padding: '6px 0',
                        borderBottom: '1px dashed var(--line-dashed)',
                      }}
                    >
                      <div>
                        <strong>{u.username}</strong>
                        <div
                          style={{ color: 'var(--muted)', fontSize: '0.9rem' }}
                        >
                          {u.name || '—'}
                          {` · ${u.level}`}
                          {` · ${u.active === '1' ? 'aktif' : 'nonaktif'}`}
                        </div>
                        {(u.email || u.phone) && (
                          <div
                            style={{
                              color: 'var(--muted)',
                              fontSize: '0.85rem',
                            }}
                          >
                            {[u.email, u.phone].filter(Boolean).join(' · ')}
                          </div>
                        )}
                        {u.shift_id && (
                          <div
                            style={{
                              color: 'var(--muted)',
                              fontSize: '0.85rem',
                            }}
                          >
                            Shift: {shiftLabelForUser(u.shift_id)}
                          </div>
                        )}
                      </div>
                      <div className='actions' style={{ marginTop: 0 }}>
                        <button
                          className='btn btn-sm btn-edit'
                          type='button'
                          disabled={busy || !canUserUpdate}
                          aria-label='Edit'
                          onClick={() => openUserEdit(u)}
                        >
                          <EditIcon />
                          <span className='btn-label'>Edit</span>
                        </button>
                        <button
                          className='btn btn-sm btn-danger'
                          type='button'
                          disabled={busy || !canUserDelete}
                          aria-label='Hapus'
                          onClick={() =>
                            setModal({ type: 'delete-user', user: u })
                          }
                        >
                          <TrashIcon />
                          <span className='btn-label'>Hapus</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
                {filteredMasterUsers.length > MASTER_PAGE_SIZE && (
                  <Pager
                    page={masterUserPageSafe}
                    totalPages={masterUserTotalPages}
                    onChange={setMasterUserPage}
                  />
                )}
              </div>
              <div className='master-foot actions'>
                <button className='btn' onClick={closeModal}>
                  <CloseIcon />
                  <span className='btn-label'>Tutup</span>
                </button>
                <button
                  className='btn btn-primary'
                  disabled={busy || !canUserCreate}
                  onClick={openUserCreate}
                >
                  + User baru
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'user-import-preview' && (
          <div className='modal-backdrop import-preview-backdrop'>
            <div
              className='modal import-preview-screen'
              role='dialog'
              aria-modal='true'
              aria-labelledby='user-import-preview-title'
            >
              {busy && <BusyOverlay label='Mengimpor...' />}
              <div className='import-preview-head'>
                <h3 id='user-import-preview-title'>Review import user</h3>
                <p className='import-preview-lead'>
                  Centang baris OK yang ingin dimasukkan. Password kosong pada
                  update = password lama tetap dipakai.
                </p>
                {error && <div className='error'>{error}</div>}
                <div className='import-preview-summary'>
                  <span className='import-preview-ok'>OK: {modal.okCount}</span>
                  <span className='import-preview-err'>
                    Error: {modal.errorCount}
                  </span>
                  <span>
                    Dipilih:{' '}
                    {
                      modal.rows.filter((r) => r.ok && modal.selected[r.row])
                        .length
                    }
                  </span>
                </div>
                <div className='import-preview-toolbar'>
                  <label className='import-preview-select-all'>
                    <input
                      type='checkbox'
                      checked={
                        modal.okCount > 0 &&
                        modal.rows
                          .filter((r) => r.ok)
                          .every((r) => modal.selected[r.row])
                      }
                      disabled={modal.okCount === 0 || busy}
                      onChange={(e) => {
                        const next: Record<number, boolean> = {
                          ...modal.selected,
                        };
                        for (const r of modal.rows) {
                          if (r.ok) next[r.row] = e.target.checked;
                        }
                        setModal({ ...modal, selected: next });
                      }}
                    />
                    Pilih semua OK
                  </label>
                </div>
              </div>
              <div className='import-preview-table-wrap'>
                <table className='import-preview-table'>
                  <thead>
                    <tr>
                      <th style={{ width: 36 }}></th>
                      <th>Baris</th>
                      <th>Status</th>
                      <th>Aksi</th>
                      <th>Username</th>
                      <th>Nama</th>
                      <th>Level</th>
                      <th>Shift</th>
                      <th>Aktif</th>
                      <th>Keterangan</th>
                    </tr>
                  </thead>
                  <tbody>
                    {modal.rows.length === 0 && (
                      <tr>
                        <td colSpan={10} style={{ color: 'var(--muted)' }}>
                          Tidak ada baris data di file.
                        </td>
                      </tr>
                    )}
                    {modal.rows.map((r) => (
                      <tr
                        key={r.row}
                        className={r.ok ? 'import-row-ok' : 'import-row-err'}
                      >
                        <td>
                          <input
                            type='checkbox'
                            disabled={!r.ok || busy}
                            checked={Boolean(r.ok && modal.selected[r.row])}
                            onChange={(e) => {
                              setModal({
                                ...modal,
                                selected: {
                                  ...modal.selected,
                                  [r.row]: e.target.checked,
                                },
                              });
                            }}
                            aria-label={`Pilih baris ${r.row}`}
                          />
                        </td>
                        <td>{r.row}</td>
                        <td>
                          <span
                            className={
                              r.ok ? 'badge badge-ok' : 'badge badge-err'
                            }
                          >
                            {r.ok ? 'OK' : 'Error'}
                          </span>
                        </td>
                        <td>
                          {r.ok
                            ? r.action === 'update'
                              ? 'Update'
                              : 'Baru'
                            : '—'}
                        </td>
                        <td>{r.username || '—'}</td>
                        <td>{r.name || '—'}</td>
                        <td>{r.level || '—'}</td>
                        <td>{r.shift_name || '—'}</td>
                        <td>
                          {r.active === '0'
                            ? 'nonaktif'
                            : r.active === '1'
                            ? 'aktif'
                            : '—'}
                        </td>
                        <td className='import-preview-note'>
                          {r.error ||
                            (r.ok
                              ? r.action === 'create'
                                ? 'Siap dibuat'
                                : r.password
                                ? 'Update (+password baru)'
                                : 'Update (password tetap)'
                              : '')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className='import-preview-foot actions'>
                <button
                  className='btn'
                  disabled={busy}
                  onClick={() => {
                    setError('');
                    setModal({ type: 'users' });
                  }}
                >
                  Batal
                </button>
                <button
                  className='btn btn-primary'
                  disabled={
                    busy ||
                    !modal.rows.some((r) => r.ok && modal.selected[r.row])
                  }
                  onClick={() => void commitUserImportPreview()}
                >
                  Impor terpilih
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'user-form' && (
          <div
            className='modal-backdrop'
            onClick={() => setModal({ type: 'users' })}
          >
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Menyimpan...' />}
              <h3>{modal.mode === 'create' ? 'User baru' : 'Edit user'}</h3>
              {error && <div className='error'>{error}</div>}
              <div className='form'>
                <label>
                  Username *
                  <input
                    value={userForm.username}
                    onChange={(e) =>
                      setUserForm({ ...userForm, username: e.target.value })
                    }
                    autoComplete='off'
                    required
                  />
                </label>
                <label>
                  Password{' '}
                  {modal.mode === 'create'
                    ? '*'
                    : '(kosongkan jika tidak diubah)'}
                  <input
                    type='password'
                    value={userForm.password}
                    onChange={(e) =>
                      setUserForm({ ...userForm, password: e.target.value })
                    }
                    autoComplete='new-password'
                    required={modal.mode === 'create'}
                  />
                </label>
                <label>
                  Nama tampilan
                  <input
                    value={userForm.name}
                    onChange={(e) =>
                      setUserForm({ ...userForm, name: e.target.value })
                    }
                  />
                </label>
                <label>
                  Email
                  <input
                    type='email'
                    value={userForm.email}
                    onChange={(e) =>
                      setUserForm({ ...userForm, email: e.target.value })
                    }
                    autoComplete='email'
                  />
                </label>
                <label>
                  No. Telp
                  <input
                    type='tel'
                    value={userForm.phone}
                    onChange={(e) =>
                      setUserForm({ ...userForm, phone: e.target.value })
                    }
                    autoComplete='tel'
                  />
                </label>
                <label>
                  Level akses *
                  <select
                    value={userForm.level}
                    onChange={(e) =>
                      setUserForm({
                        ...userForm,
                        level: e.target.value as UserLevel,
                      })
                    }
                    required
                  >
                    {USER_LEVELS.map((level) => (
                      <option key={level} value={level}>
                        {level}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {t('master.userShift')}
                  <SearchableSelect
                    value={userForm.shift_id}
                    placeholder={t('master.userShiftNone')}
                    emptyMessage='Tidak ada shift yang cocok'
                    aria-label={t('master.userShift')}
                    options={[
                      {
                        value: '',
                        label: t('master.userShiftNone'),
                        searchText: 'none kosong clear',
                      },
                      ...masterShifts
                        .filter(
                          (s) => s.active === '1' || s.id === userForm.shift_id
                        )
                        .map((s) => ({
                          value: s.id,
                          label: `${s.name}${
                            s.active !== '1' ? ' (nonaktif)' : ''
                          }`,
                          searchText: s.name,
                        })),
                    ]}
                    onChange={(next) =>
                      setUserForm({ ...userForm, shift_id: next })
                    }
                  />
                </label>
                <label>
                  Status *
                  <select
                    value={userForm.active}
                    onChange={(e) =>
                      setUserForm({ ...userForm, active: e.target.value })
                    }
                    required
                  >
                    <option value='1'>aktif</option>
                    <option value='0'>nonaktif</option>
                  </select>
                </label>
                <div className='actions'>
                  <button
                    className='btn'
                    onClick={() => setModal({ type: 'users' })}
                  >
                    Kembali
                  </button>
                  <button
                    className='btn btn-primary'
                    disabled={busy || !userFormValid}
                    onClick={saveUser}
                  >
                    <BusyLabel
                      busy={busy}
                      idle='Simpan'
                      pending='Menyimpan...'
                    />
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'delete-user' && (
          <div
            className='modal-backdrop'
            onClick={() => setModal({ type: 'users' })}
          >
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Menghapus...' />}
              <h3>Hapus user</h3>
              {error && <div className='error'>{error}</div>}
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.user.username}
                {modal.user.name ? ` — ${modal.user.name}` : ''}
              </p>
              <p style={{ margin: '0 0 16px' }}>
                Hapus user ini permanen dari database? User aktif terakhir tidak
                bisa dihapus.
              </p>
              <div className='actions'>
                <button
                  className='btn'
                  onClick={() => setModal({ type: 'users' })}
                >
                  Kembali
                </button>
                <button
                  className='btn btn-danger'
                  disabled={busy}
                  onClick={confirmDeleteUser}
                >
                  <BusyLabel
                    busy={busy}
                    idle='Ya, hapus'
                    pending='Menghapus...'
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'attendance' && (
          <div className='modal-backdrop master-backdrop' onClick={closeModal}>
            <div
              className='modal master-screen'
              role='dialog'
              aria-modal='true'
              aria-labelledby='master-attendance-title'
              onClick={(e) => e.stopPropagation()}
            >
              {busy && <BusyOverlay />}
              <div className='master-head'>
                <h3 id='master-attendance-title'>Daftar Hadir</h3>
                <p className='master-lead'>
                  Absensi / <strong>Meals Request</strong> dibanding master
                  teknisi (No. ID Badge = SN). Ada di meals/hadir →{' '}
                  <strong>available</strong>; tidak ada →{' '}
                  <strong>offline</strong> (status busy tidak diubah).
                </p>
                {error && <div className='error'>{error}</div>}
                {attendanceImportMsg && (
                  <p style={{ color: 'var(--green)', marginTop: 0 }}>
                    {attendanceImportMsg}
                  </p>
                )}
                {(canAttendanceCreate || canTechUpdate) && (
                  <details className='master-tools'>
                    <summary>Upload / sync Meals</summary>
                    <div className='master-tools-body form'>
                      {canAttendanceCreate && (
                        <>
                          <label>
                            Upload absensi Excel (.xlsx)
                            <input
                              type='file'
                              accept='.xlsx,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
                              disabled={busy}
                              onChange={(e) => {
                                const file = e.target.files?.[0];
                                e.target.value = '';
                                if (file) importAttendanceFile(file);
                              }}
                            />
                          </label>
                          <label className='check-item'>
                            <input
                              type='checkbox'
                              checked={attendanceSyncTech}
                              disabled={!canTechUpdate}
                              onChange={(e) =>
                                setAttendanceSyncTech(e.target.checked)
                              }
                            />
                            <span>
                              Sync status teknisi (hadir → available; tidak
                              hadir / tidak di file → offline)
                            </span>
                          </label>
                        </>
                      )}
                      {canTechUpdate && (
                        <>
                          <div
                            className='actions'
                            style={{ marginTop: 8, flexWrap: 'wrap', gap: 8 }}
                          >
                            <button
                              type='button'
                              className='btn primary'
                              disabled={busy}
                              onClick={() => void syncMealsPresence()}
                              title='Unduh Meals Request via Microsoft Graph lalu set available/offline'
                            >
                              Sync Meals SharePoint
                            </button>
                          </div>
                          <label>
                            Atau upload Meals Request (.xlsx) untuk presence
                            <input
                              type='file'
                              accept='.xlsx,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
                              disabled={busy}
                              onChange={(e) => {
                                const file = e.target.files?.[0];
                                e.target.value = '';
                                if (file) void syncMealsPresence({ file });
                              }}
                            />
                          </label>
                          <p
                            style={{
                              color: 'var(--muted)',
                              fontSize: 12,
                              margin: 0,
                            }}
                          >
                            Graph: set AZURE_* + SHAREPOINT_MEALS_EXCEL_URL.
                            Tanpa Entra, unduh file / pakai Power Automate lalu
                            upload di sini.
                          </p>
                        </>
                      )}
                    </div>
                  </details>
                )}
                <div
                  className='panel-search-row'
                  style={{ justifyContent: 'stretch', flexWrap: 'wrap' }}
                >
                  <select
                    className='master-filter-select'
                    value={attendanceDateFilter}
                    onChange={(e) => setAttendanceDateFilter(e.target.value)}
                    aria-label='Filter tanggal'
                  >
                    <option value=''>Semua tanggal</option>
                    {attendanceDates.map((d) => (
                      <option key={d} value={d}>
                        {d}
                      </option>
                    ))}
                  </select>
                  <div className='search-pair'>
                    <input
                      className='panel-search'
                      style={{ maxWidth: 'none', flex: 1 }}
                      type='search'
                      value={attendanceDraft}
                      onChange={(e) => {
                        const v = e.target.value;
                        setAttendanceDraft(v);
                        if (!v.trim()) clearAttendanceSearch();
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          applyAttendanceSearch();
                        }
                      }}
                      placeholder='Cari nama, Pernr, status...'
                      aria-label='Cari daftar hadir'
                    />
                    <button
                      type='button'
                      className='btn'
                      aria-label='Cari'
                      onClick={applyAttendanceSearch}
                    >
                      <SearchIcon />
                    </button>
                  </div>
                  {(attendanceQuery || attendanceDateFilter) && (
                    <button
                      type='button'
                      className='btn'
                      onClick={() => {
                        clearAttendanceSearch();
                        setAttendanceDateFilter('');
                      }}
                    >
                      Reset
                    </button>
                  )}
                </div>
              </div>
              <div className='master-body'>
                <div className='check-list'>
                  {(data?.attendance || []).length === 0 && (
                    <span style={{ color: 'var(--muted)' }}>
                      Belum ada data hadir. Upload Excel untuk mulai.
                    </span>
                  )}
                  {(data?.attendance || []).length > 0 &&
                    filteredAttendance.length === 0 && (
                      <span style={{ color: 'var(--muted)' }}>
                        Tidak ada data yang cocok.
                      </span>
                    )}
                  {pagedAttendance.map((a) => (
                    <div
                      key={a.id}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        gap: 8,
                        alignItems: 'center',
                        padding: '6px 0',
                        borderBottom: '1px dashed var(--line-dashed)',
                      }}
                    >
                      <div>
                        <strong>{a.technician_name}</strong>
                        <div
                          style={{ color: 'var(--muted)', fontSize: '0.9rem' }}
                        >
                          {a.date}
                          {a.pernr ? ` · ${a.pernr}` : ''}
                          {` · ${a.status}`}
                          {a.dws ? ` · ${a.dws}` : ''}
                          {!a.technician_id ? ' · belum match' : ''}
                        </div>
                      </div>
                      <div className='actions' style={{ marginTop: 0 }}>
                        <button
                          className='btn btn-sm btn-edit'
                          type='button'
                          disabled={busy || !canAttendanceUpdate}
                          aria-label='Edit'
                          onClick={() => openAttendanceEdit(a)}
                        >
                          <EditIcon />
                          <span className='btn-label'>Edit</span>
                        </button>
                        <button
                          className='btn btn-sm btn-danger'
                          type='button'
                          disabled={busy || !canAttendanceDelete}
                          aria-label='Hapus'
                          onClick={() =>
                            setModal({ type: 'delete-attendance', row: a })
                          }
                        >
                          <TrashIcon />
                          <span className='btn-label'>Hapus</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
                {filteredAttendance.length > MASTER_PAGE_SIZE && (
                  <Pager
                    page={attendancePageSafe}
                    totalPages={attendanceTotalPages}
                    onChange={setAttendancePage}
                  />
                )}
              </div>
              <div className='master-foot actions'>
                <button className='btn' onClick={closeModal}>
                  <CloseIcon />
                  <span className='btn-label'>Tutup</span>
                </button>
                <button
                  className='btn btn-primary'
                  disabled={busy || !canAttendanceCreate}
                  onClick={openAttendanceCreate}
                >
                  + Hadir baru
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'attendance-form' && (
          <div
            className='modal-backdrop'
            onClick={() => setModal({ type: 'attendance' })}
          >
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Menyimpan...' />}
              <h3>
                {modal.mode === 'create' ? 'Hadir baru' : 'Edit daftar hadir'}
              </h3>
              {error && <div className='error'>{error}</div>}
              <div className='form'>
                <label>
                  Tanggal *
                  <input
                    type='date'
                    value={attendanceForm.date}
                    onChange={(e) =>
                      setAttendanceForm({
                        ...attendanceForm,
                        date: e.target.value,
                      })
                    }
                    required
                  />
                </label>
                <label>
                  Teknisi (opsional — auto isi nama/Pernr)
                  <select
                    value={attendanceForm.technician_id}
                    onChange={(e) => {
                      const id = e.target.value;
                      const tech = attendanceTechnicians.find(
                        (t) => t.id === id
                      );
                      setAttendanceForm({
                        ...attendanceForm,
                        technician_id: id,
                        technician_name:
                          tech?.name || attendanceForm.technician_name,
                        pernr: tech?.sn || attendanceForm.pernr,
                      });
                    }}
                  >
                    <option value=''>— Pilih teknisi —</option>
                    {attendanceTechnicians.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name} ({t.sn})
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Nama *
                  <input
                    value={attendanceForm.technician_name}
                    onChange={(e) =>
                      setAttendanceForm({
                        ...attendanceForm,
                        technician_name: e.target.value,
                      })
                    }
                    required
                  />
                </label>
                <label>
                  Pernr / SN
                  <input
                    value={attendanceForm.pernr}
                    onChange={(e) =>
                      setAttendanceForm({
                        ...attendanceForm,
                        pernr: e.target.value,
                      })
                    }
                  />
                </label>
                <label>
                  Status *
                  <select
                    value={attendanceForm.status}
                    onChange={(e) =>
                      setAttendanceForm({
                        ...attendanceForm,
                        status: e.target.value as AttendanceStatus,
                      })
                    }
                  >
                    <option value='hadir'>hadir</option>
                    <option value='izin'>izin</option>
                    <option value='sakit'>sakit</option>
                    <option value='off'>off</option>
                    <option value='alpha'>alpha</option>
                  </select>
                </label>
                <label>
                  DWS
                  <input
                    value={attendanceForm.dws}
                    onChange={(e) =>
                      setAttendanceForm({
                        ...attendanceForm,
                        dws: e.target.value,
                      })
                    }
                  />
                </label>
                <label>
                  Clock in
                  <input
                    value={attendanceForm.check_in}
                    onChange={(e) =>
                      setAttendanceForm({
                        ...attendanceForm,
                        check_in: e.target.value,
                      })
                    }
                    placeholder='HH:mm'
                  />
                </label>
                <label>
                  Clock out
                  <input
                    value={attendanceForm.check_out}
                    onChange={(e) =>
                      setAttendanceForm({
                        ...attendanceForm,
                        check_out: e.target.value,
                      })
                    }
                    placeholder='HH:mm'
                  />
                </label>
                <label>
                  Absence
                  <input
                    value={attendanceForm.absence}
                    onChange={(e) =>
                      setAttendanceForm({
                        ...attendanceForm,
                        absence: e.target.value,
                      })
                    }
                  />
                </label>
                <label>
                  Catatan
                  <input
                    value={attendanceForm.note}
                    onChange={(e) =>
                      setAttendanceForm({
                        ...attendanceForm,
                        note: e.target.value,
                      })
                    }
                  />
                </label>
                <div className='actions'>
                  <button
                    className='btn'
                    onClick={() => setModal({ type: 'attendance' })}
                  >
                    Kembali
                  </button>
                  <button
                    className='btn btn-primary'
                    disabled={
                      busy ||
                      !attendanceForm.date ||
                      !attendanceForm.technician_name.trim()
                    }
                    onClick={saveAttendance}
                  >
                    <BusyLabel
                      busy={busy}
                      idle='Simpan'
                      pending='Menyimpan...'
                    />
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'delete-attendance' && (
          <div
            className='modal-backdrop'
            onClick={() => setModal({ type: 'attendance' })}
          >
            <div className='modal' onClick={(e) => e.stopPropagation()}>
              {busy && <BusyOverlay label='Menghapus...' />}
              <h3>Hapus daftar hadir</h3>
              <p style={{ color: 'var(--muted)', marginTop: 0 }}>
                {modal.row.technician_name} — {modal.row.date}
                {modal.row.pernr ? ` · ${modal.row.pernr}` : ''}
              </p>
              <p style={{ margin: '0 0 16px' }}>
                Hapus data hadir ini permanen?
              </p>
              <div className='actions'>
                <button
                  className='btn'
                  onClick={() => setModal({ type: 'attendance' })}
                >
                  Kembali
                </button>
                <button
                  className='btn btn-danger'
                  disabled={busy}
                  onClick={confirmDeleteAttendance}
                >
                  <BusyLabel
                    busy={busy}
                    idle='Ya, hapus'
                    pending='Menghapus...'
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {modal?.type === 'backups' && (
          <div className='modal-backdrop master-backdrop' onClick={closeModal}>
            <div
              className='modal master-screen'
              role='dialog'
              aria-modal='true'
              aria-label='Backup data'
              onClick={(e) => e.stopPropagation()}
            >
              <JobBackupPage embedded onBack={closeModal} />
            </div>
          </div>
        )}

        {modal?.type === 'settings' && (
          <div className='modal-backdrop master-backdrop' onClick={closeModal}>
            <div
              className='modal master-screen'
              role='dialog'
              aria-modal='true'
              aria-labelledby='master-settings-title'
              onClick={(e) => e.stopPropagation()}
            >
              <div className='master-head'>
                <h3 id='master-settings-title'>Settings</h3>
                <p className='master-lead'>
                  Sembunyikan panel di board. Preferensi tersimpan di browser
                  ini.
                </p>
              </div>
              <div className='master-body'>
                <div className='form'>
                  <label className='check-item' style={{ padding: '10px 0' }}>
                    <input
                      type='checkbox'
                      checked={hideTechPanel}
                      onChange={toggleHideTechPanel}
                    />
                    <span>
                      <strong>Sembunyikan panel Teknisi</strong>
                      <div
                        style={{ color: 'var(--muted)', fontSize: '0.85rem' }}
                      >
                        Kolom available / busy / offline tidak ditampilkan
                      </div>
                    </span>
                  </label>
                  <label className='check-item' style={{ padding: '10px 0' }}>
                    <input
                      type='checkbox'
                      checked={hideJobPanel}
                      onChange={toggleHideJobPanel}
                    />
                    <span>
                      <strong>Sembunyikan panel Job</strong>
                      <div
                        style={{ color: 'var(--muted)', fontSize: '0.85rem' }}
                      >
                        Job aktif, antrian, dan riwayat tidak ditampilkan
                      </div>
                    </span>
                  </label>
                </div>
              </div>
              <div className='master-foot actions'>
                <button className='btn btn-primary' onClick={closeModal}>
                  Selesai
                </button>
              </div>
            </div>
          </div>
        )}
      </main>
    </>
  );
}
