import ExcelJS from "exceljs";
import { v4 as uuidv4 } from "uuid";
import type {
  Job,
  JobAssignee,
  JobEvent,
  JobEventType,
  JobStep,
  JobStatus,
  JobWithDetails,
  StepStatus,
  Technician,
  TechnicianStatus,
  Unit,
  Attendance,
  AttendanceStatus,
  AppUser,
  AppUserPublic,
  DashboardData,
  UserLevel,
  AuditActor,
  AuditLogEntry,
  JobHandover,
  JobPartLoan,
  PartLoanStatus,
  Shift,
} from "./types";
import { USER_LEVELS, normalizeJobPriority } from "./types";
import { assertCustomerForWrite, customerLabel } from "./customers";
import { assertJobPriorityForWrite } from "./job-priorities";
import { listShifts, shiftLabel } from "./shifts";
import {
  calcElapsedSec,
  calcProgressPct,
  calcStepElapsedSec,
  clientTimeIso,
  formatDuration,
  nowIso,
} from "./duration";
import {
  assignedIdsFromAssignees,
  displayStepTechnicianIds,
  mergeInProgressStepTechnicians,
  parseStepTechnicianIds,
  selectedStepTechnicianIds,
  serializeStepTechnicianIds,
  stampEmptyTechnicianIds,
  technicianNamesByIds,
} from "./step-technicians";
import { attachStepPhotoUrl, MAX_STEP_PHOTOS, parseStepPhotos, serializeStepPhotos, stepHasPhoto } from "./step-photo-url";
import {
  attachJobPhotoUrl,
  MAX_JOB_PHOTOS,
  parseJobPhotos,
  serializeJobPhotos,
} from "./job-photo-url";
import {
  attachStepNotes,
  formatStepNotesPlain,
  hydrateStepNotes,
  parseStepNotes,
  serializeStepNotes,
  stepHasNote,
  withAppendedStepNote,
  withUpdatedStepNote,
} from "./step-notes";
import {
  deleteOneStepPhoto,
  deleteStepPhotoFiles,
  saveStepPhotoFromBase64,
} from "./step-photo";
import {
  deleteOneJobPhoto,
  saveJobPhotoFromBase64,
} from "./job-photo";
import {
  deleteStepNotePdf,
  saveStepNotePdfFromBase64,
} from "./step-note-file";
import {
  deleteUserPhotoFiles,
  saveUserPhotoFromBase64,
  userPhotoPublicUrl,
} from "./user-photo";
import { fetchDashboardSummary } from "@/lib/board-list";
import { broadcastDashboardChanged } from "./realtime/hub";
import {
  notifyHandoverWhatsApp,
  type HandoverNotifySnapshot,
} from "./wa-notify";
import {
  appendJobChangeBackup,
  getJobChangeBackup,
  markJobChangeBackupUndone,
  parseBundle,
  techSnap,
  type JobChangeBundle,
} from "./job-change-backup";
import {
  getJobTemplate,
  stepsFromTemplate,
} from "./job-templates";
import { archiveDeletedJob } from "./job-delete-archive";
import {
  archiveCompletedJob,
  listCompletedJobDetails,
  takeCompletedJobFromArchive,
} from "./job-completed-archive";
import {
  archiveCancelledJob,
  listCancelledJobDetails,
  takeCancelledJobFromArchive,
} from "./job-cancelled-archive";
import {
  originalJobIdFromArchive,
  rebindJobBundleIds,
} from "./archive-job-ids";
import {
  loadMysqlWorkbook,
  saveMysqlWorkbook,
  readMysqlRows,
  writeMysqlSheet,
  MysqlWorkbook,
  MysqlSheet,
  type DbRow,
} from "@/db/mysql-workbook";
import {
  hashPassword,
  needsPasswordHash,
  verifyPassword,
} from "./password";
import { syncJobOwnerDisplayNames } from "@/lib/job-owner-names";
import {
  canAssignTechnicians,
  canDelegateJob,
  canDeleteJobNotes,
  canEditExistingStepNote,
  canEditStepEvidence,
  canCompleteStep,
  canManageActiveJob,
  canOperateJobProgress,
  canWriteJobNotes,
  technicianIdForUser,
  JOB_MANAGE_DENIED_MSG,
  type AccessLevel,
} from "./permissions";

/** Runtime DB workbook name in MySQL (replaces data/workshop.xlsx). */
const WORKSHOP_DB = "workshop";

const SHEETS = {
  technicians: "Technicians",
  units: "Units",
  jobs: "Jobs",
  assignees: "JobAssignees",
  steps: "JobSteps",
  events: "JobEvents",
  attendance: "Attendance",
  users: "Users",
  audit: "AuditLog",
  handovers: "JobHandovers",
  partLoans: "JobPartLoans",
} as const;

type Row = DbRow;

/** Serialize all DB read/write to avoid concurrent mutation races. */
let dbQueue: Promise<unknown> = Promise.resolve();

function withDbLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = dbQueue.then(fn, fn);
  dbQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function cellStr(v: ExcelJS.CellValue | string | number | undefined): string {
  if (v == null) return "";
  if (typeof v === "number" && Number.isFinite(v)) {
    // Badge / Pernr / SN from Excel often arrive as numbers (avoid "57246.0")
    if (Number.isInteger(v) || Math.abs(v - Math.round(v)) < 1e-9) {
      return String(Math.round(v));
    }
    return String(v);
  }
  if (typeof v === "object" && "text" in v) return String(v.text ?? "");
  if (typeof v === "object" && "result" in v) return cellStr(v.result as ExcelJS.CellValue);
  return String(v);
}

/** Pernr / SN — bukan Badge ID (field terpisah). */
const TECH_SN_HEADERS = [
  "sn",
  "sn / pernr",
  "sn/pernr",
  "sn pernr",
  "sn kpc",
  "skill",
  "pernr",
  "nik",
  "kpc",
] as const;

const TECH_BADGE_HEADERS = [
  "no. id badge",
  "no id badge",
  "id badge",
  "badge id",
  "badge_id",
  "badge",
] as const;

const TECH_EMAIL_HEADERS = [
  "email",
  "e-mail",
  "e mail",
  "mail",
] as const;

const TECH_NAME_HEADERS = [
  "nama karyawan",
  "name employee",
  "name",
  "nama",
] as const;

function normalizeTechEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

function isValidTechEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function validateTechnicianFields(
  input: {
    name: string;
    sn: string;
    badge_id: string;
    email: string;
    phone: string;
  },
  techs: Technician[],
  excludeId?: string
): {
  name: string;
  sn: string;
  badge_id: string;
  email: string;
  phone: string;
} {
  const name = input.name.trim();
  const sn = input.sn.trim();
  const badge_id = input.badge_id.trim();
  const email = normalizeTechEmail(input.email);
  const phone = input.phone.trim();
  if (!name || !sn || !badge_id || !email || !phone) {
    throw new Error(
      "nama, SN/Pernr, Badge ID, email, dan telepon wajib diisi"
    );
  }
  if (!isValidTechEmail(email)) {
    throw new Error("Format email tidak valid");
  }
  const others = techs.filter((t) => t.id !== excludeId);
  const snKey = sn.toLowerCase();
  const badgeKey = badge_id.toLowerCase();
  if (others.some((t) => t.sn.trim().toLowerCase() === snKey)) {
    throw new Error(`SN/Pernr "${sn}" sudah dipakai teknisi lain`);
  }
  if (others.some((t) => (t.badge_id || "").trim().toLowerCase() === badgeKey)) {
    throw new Error(`Badge ID "${badge_id}" sudah dipakai teknisi lain`);
  }
  if (others.some((t) => normalizeTechEmail(t.email || "") === email)) {
    throw new Error(`Email "${email}" sudah dipakai teknisi lain`);
  }
  return { name, sn, badge_id, email, phone };
}

function resolveForemanSuperior(
  wb: MysqlWorkbook,
  superiorUserId: string | undefined,
  previous?: { superior_user_id: string; superior_user_name: string }
): { superior_user_id: string; superior_user_name: string } {
  if (superiorUserId === undefined) {
    return {
      superior_user_id: previous?.superior_user_id || "",
      superior_user_name: previous?.superior_user_name || "",
    };
  }
  const id = superiorUserId.trim();
  if (!id) return { superior_user_id: "", superior_user_name: "" };
  const u = readUsers(wb).find(
    (x) => x.id === id && x.active === "1" && x.level === "foreman"
  );
  if (!u) throw new Error("Superior harus foreman aktif");
  return {
    superior_user_id: u.id,
    superior_user_name: (u.name || u.username).trim(),
  };
}

function findSheetHeader(
  ws: ExcelJS.Worksheet,
  snNames: readonly string[],
  nameNames: readonly string[],
  maxScan = 40
): { headerRow: number; headerMap: Record<string, number> } | null {
  let snOnly: { headerRow: number; headerMap: Record<string, number> } | null =
    null;
  for (let r = 1; r <= Math.min(maxScan, ws.rowCount || maxScan); r++) {
    const headerMap: Record<string, number> = {};
    ws.getRow(r).eachCell((cell, col) => {
      const key = cellStr(cell.value).trim().toLowerCase();
      if (key) headerMap[key] = col;
    });
    const hasSn = snNames.some((n) => headerMap[n]);
    const hasName = nameNames.some((n) => headerMap[n]);
    if (hasSn && hasName) return { headerRow: r, headerMap };
    if (hasSn && !snOnly) snOnly = { headerRow: r, headerMap };
  }
  return snOnly;
}

function headerCol(
  headerMap: Record<string, number>,
  ...names: string[]
): number {
  for (const n of names) {
    const c = headerMap[n.toLowerCase()];
    if (c) return c;
  }
  return 0;
}

/** Collect unique No. ID Badge / Pernr / SN values from a meals or roster workbook. */
function extractPresenceBadgesFromWorkbook(src: ExcelJS.Workbook): {
  badges: Set<string>;
  namesByBadge: Map<string, string>;
  sheetUsed: string;
} {
  const badges = new Set<string>();
  const namesByBadge = new Map<string, string>();
  let sheetUsed = "";

  const sheets = [...src.worksheets].sort((a, b) => {
    const score = (n: string) => {
      const x = n.toLowerCase();
      if (x.includes("formula")) return 0;
      if (x.includes("regular") || x.includes("additional")) return 1;
      return 2;
    };
    return score(a.name) - score(b.name);
  });

  for (const ws of sheets) {
    const found = findSheetHeader(ws, TECH_SN_HEADERS, TECH_NAME_HEADERS);
    if (!found) continue;
    if (!sheetUsed) sheetUsed = ws.name;
    const cSn = headerCol(found.headerMap, ...TECH_SN_HEADERS);
    const cName = headerCol(found.headerMap, ...TECH_NAME_HEADERS);
    if (!cSn) continue;

    ws.eachRow((row, rowNumber) => {
      if (rowNumber <= found.headerRow) return;
      const badge = cellStr(row.getCell(cSn).value).trim();
      if (!badge) return;
      const key = badge.toLowerCase();
      badges.add(key);
      if (cName) {
        const name = cellStr(row.getCell(cName).value).trim();
        if (name && !namesByBadge.has(key)) namesByBadge.set(key, name);
      }
    });
  }

  return { badges, namesByBadge, sheetUsed };
}

async function loadWorkbook(): Promise<MysqlWorkbook> {
  return loadMysqlWorkbook(WORKSHOP_DB);
}

async function saveWorkbook(wb: MysqlWorkbook) {
  await saveMysqlWorkbook(wb);
  broadcastDashboardChanged();
}

function getSheet(wb: MysqlWorkbook, name: string): MysqlSheet {
  return wb.getWorksheet(name) ?? wb.addWorksheet(name);
}

function readRows(ws: MysqlSheet): Row[] {
  return readMysqlRows(ws);
}

function writeSheet(
  wb: MysqlWorkbook,
  name: string,
  headers: string[],
  rows: Row[]
) {
  writeMysqlSheet(wb, name, headers, rows);
}

function mapTechnician(r: Row): Technician {
  return {
    id: String(r.id || ""),
    name: String(r.name || ""),
    sn: String(r.sn || r.skill || ""),
    badge_id: String(r.badge_id || ""),
    email: String(r.email || ""),
    status: String(r.status || "available") as TechnicianStatus,
    current_job_id: String(r.current_job_id || ""),
    phone: String(r.phone || ""),
    superior_user_id: String(r.superior_user_id || ""),
    superior_user_name: String(r.superior_user_name || ""),
    user_id: String(r.user_id || ""),
  };
}

function mapJob(r: Row): Job {
  return attachJobPhotoUrl({
    id: String(r.id || ""),
    title: String(r.title || ""),
    priority: normalizeJobPriority(r.priority),
    unit: String(r.unit || ""),
    unit_id: String(r.unit_id || ""),
    customer: String(r.customer || ""),
    customer_id: String(r.customer_id || ""),
    smu: Number(r.smu || 0),
    arrived_at: String(r.arrived_at || ""),
    promise_at: String(r.promise_at || ""),
    est_revision_at: String(r.est_revision_at || ""),
    release_at: String(r.release_at || ""),
    description: String(r.description || ""),
    status: String(r.status || "queued") as JobStatus,
    technician_id: String(r.technician_id || ""),
    template_id: String(r.template_id || ""),
    created_at: String(r.created_at || ""),
    started_at: String(r.started_at || ""),
    completed_at: String(r.completed_at || ""),
    paused_at: String(r.paused_at || ""),
    total_paused_sec: Number(r.total_paused_sec || 0),
    estimated_minutes: Number(r.estimated_minutes || 0),
    photo_name: String(r.photo_name || ""),
    photos: r.photos,
    assigned_by_user_id: String(r.assigned_by_user_id || ""),
    assigned_by_user_name: String(r.assigned_by_user_name || ""),
    assigned_by_user_level: String(r.assigned_by_user_level || ""),
    delegated_to_user_id: String(r.delegated_to_user_id || ""),
    delegated_to_user_name: String(r.delegated_to_user_name || ""),
    delegated_at: String(r.delegated_at || ""),
    delegated_by_user_id: String(r.delegated_by_user_id || ""),
  });
}

function clearJobDelegation(job: Job) {
  job.delegated_to_user_id = "";
  job.delegated_to_user_name = "";
  job.delegated_at = "";
  job.delegated_by_user_id = "";
}

function setJobAssigner(job: Job, actor: AuditActor | null | undefined) {
  if (!actor?.user_id) return;
  job.assigned_by_user_id = actor.user_id;
  job.assigned_by_user_name = actor.user_name;
  job.assigned_by_user_level = actor.user_level;
  clearJobDelegation(job);
}

function assertJobManagePermission(
  job: Job,
  actor: AuditActor | null | undefined,
  assigneeCount: number
) {
  const level = (actor?.user_level || "guest") as AccessLevel;
  if (!canManageActiveJob(level, actor?.user_id, job, assigneeCount)) {
    throw new Error(JOB_MANAGE_DENIED_MSG);
  }
}

function assertJobNotesWritePermission(
  job: Job,
  actor: AuditActor | null | undefined,
  assignees: JobAssignee[],
  techs: Technician[]
) {
  const assignedIds = assignedIdsFromAssignees(job, assignees);
  const level = (actor?.user_level || "guest") as AccessLevel;
  const actorTechId = technicianIdForUser(actor?.user_id, techs);
  if (
    canWriteJobNotes(
      level,
      actor?.user_id,
      job,
      assignedIds,
      actorTechId,
      assigneesForJob(assignees, job.id).length
    )
  ) {
    return;
  }
  throw new Error(
    "Hanya teknisi yang di-assign ke job ini, atau pengendali job, yang boleh mengubah catatan handover / peminjaman part"
  );
}

function assertJobNotesDeletePermission(
  job: Job,
  actor: AuditActor | null | undefined,
  assigneeCount: number
) {
  const level = (actor?.user_level || "guest") as AccessLevel;
  if (!canDeleteJobNotes(level, actor?.user_id, job, assigneeCount)) {
    throw new Error(
      "Hanya foreman pengendali job yang boleh menghapus catatan handover / peminjaman part"
    );
  }
}

function assertAssignPermission(
  job: Job,
  actor: AuditActor | null | undefined,
  assigneeCount: number
) {
  const level = (actor?.user_level || "guest") as AccessLevel;
  if (!canAssignTechnicians(level, actor?.user_id, job, assigneeCount)) {
    throw new Error(
      "Hanya pengendali job atau superuser yang boleh assign teknisi"
    );
  }
}

function assertDelegatePermission(
  job: Job,
  actor: AuditActor | null | undefined
) {
  const level = (actor?.user_level || "guest") as AccessLevel;
  if (!canDelegateJob(level, actor?.user_id, job)) {
    throw new Error("Hanya pengendali job atau superuser yang boleh delegasi");
  }
}

function assertProgressPermission(
  job: Job,
  actor: AuditActor | null | undefined,
  assigneeCount: number
) {
  const level = (actor?.user_level || "guest") as AccessLevel;
  if (!canOperateJobProgress(level, actor?.user_id, job, assigneeCount)) {
    throw new Error(JOB_MANAGE_DENIED_MSG);
  }
}

function mapUnit(r: Row): Unit {
  return {
    id: String(r.id || ""),
    code: String(r.code || ""),
    name: String(r.name || ""),
    serial_number: String(r.serial_number || ""),
    active: String(r.active || "1") === "0" ? "0" : "1",
  };
}

function mapStep(r: Row): JobStep {
  const id = String(r.id || "");
  return attachStepNotes(
    attachStepPhotoUrl({
    id,
    job_id: String(r.job_id || ""),
    name: String(r.name || ""),
    order: Number(r.order || 0),
    status: String(r.status || "pending") as StepStatus,
    started_at: String(r.started_at || ""),
    completed_at: String(r.completed_at || ""),
    duration_sec: Number(r.duration_sec || 0),
    std_minutes: Number(r.std_minutes || 0),
    technician_ids: parseStepTechnicianIds(r.technician_ids),
    note: String(r.note || ""),
    notes: parseStepNotes(r.notes, {
      stepId: id,
      note: String(r.note || ""),
      user_id: String(r.note_updated_by_user_id || ""),
      user_name: String(r.note_updated_by_name || ""),
      at: String(r.note_updated_at || ""),
    }),
    photo_name: String(r.photo_name || ""),
    photos: parseStepPhotos(r.photos, String(r.photo_name || "")),
    note_updated_by_user_id: String(r.note_updated_by_user_id || ""),
    note_updated_by_name: String(r.note_updated_by_name || ""),
    note_updated_at: String(r.note_updated_at || ""),
    photo_updated_by_user_id: String(r.photo_updated_by_user_id || ""),
    photo_updated_by_name: String(r.photo_updated_by_name || ""),
    photo_updated_at: String(r.photo_updated_at || ""),
    })
  ) as JobStep;
}

function mapEvent(r: Row): JobEvent {
  return {
    id: String(r.id || ""),
    job_id: String(r.job_id || ""),
    type: String(r.type || "created") as JobEventType,
    note: String(r.note || ""),
    created_at: String(r.created_at || ""),
    user_id: String(r.user_id || ""),
    user_name: String(r.user_name || ""),
    user_level: String(r.user_level || ""),
  };
}

function mapAudit(r: Row): AuditLogEntry {
  return {
    id: String(r.id || ""),
    at: String(r.at || ""),
    user_id: String(r.user_id || ""),
    user_name: String(r.user_name || ""),
    user_level: String(r.user_level || ""),
    action: String(r.action || ""),
    entity: String(r.entity || ""),
    entity_id: String(r.entity_id || ""),
    detail: String(r.detail || ""),
  };
}

function mapHandover(r: Row): JobHandover {
  return {
    id: String(r.id || ""),
    job_id: String(r.job_id || ""),
    order: Number(r.order || 0),
    title: String(r.title || ""),
    shift_date: normalizeShiftDate(r.shift_date),
    from_name: String(r.from_name || ""),
    from_user_id: String(r.from_user_id || ""),
    from_shift_name: String(r.from_shift_name || "").trim(),
    to_name: String(r.to_name || ""),
    to_user_id: String(r.to_user_id || ""),
    to_shift_name: String(r.to_shift_name || "").trim(),
    done: String(r.done || "0") === "1" ? "1" : "0",
    note: String(r.note || ""),
    progress_text: String(r.progress_text || ""),
    handover_text: String(r.handover_text || ""),
    plan_technician_ids: parsePlanTechnicianIds(r.plan_technician_ids),
    next_crew_technician_ids: parsePlanTechnicianIds(
      r.next_crew_technician_ids
    ),
    now_crew_technician_ids: parsePlanTechnicianIds(r.now_crew_technician_ids),
    prev_mp_technician_ids: parsePlanTechnicianIds(r.prev_mp_technician_ids),
    header_shift_code: String(r.header_shift_code || "").trim(),
    header_next_shift_code: String(r.header_next_shift_code || "").trim(),
    header_period: String(r.header_period || "").trim(),
    user_id: String(r.user_id || ""),
    user_name: String(r.user_name || ""),
    updated_at: String(r.updated_at || ""),
  };
}

function mapPartLoan(r: Row): JobPartLoan {
  const raw = String(r.status || "open").trim().toLowerCase();
  const status: PartLoanStatus = raw === "closed" ? "closed" : "open";
  return {
    id: String(r.id || ""),
    job_id: String(r.job_id || ""),
    order: Number(r.order || 0),
    part_name: String(r.part_name || ""),
    status,
    note: String(r.note || ""),
    user_id: String(r.user_id || ""),
    user_name: String(r.user_name || ""),
    updated_at: String(r.updated_at || ""),
  };
}

function mapAssignee(r: Row): JobAssignee {
  return {
    id: String(r.id || ""),
    job_id: String(r.job_id || ""),
    technician_id: String(r.technician_id || ""),
    assigned_at: String(r.assigned_at || ""),
    is_lead: String(r.is_lead || "0"),
  };
}

function mapAttendance(r: Row): Attendance {
  const status = String(r.status || "alpha") as AttendanceStatus;
  const allowed: AttendanceStatus[] = ["hadir", "izin", "sakit", "off", "alpha"];
  return {
    id: String(r.id || ""),
    date: String(r.date || ""),
    technician_id: String(r.technician_id || ""),
    technician_name: String(r.technician_name || ""),
    pernr: String(r.pernr || ""),
    status: allowed.includes(status) ? status : "alpha",
    dws: String(r.dws || ""),
    check_in: String(r.check_in || ""),
    check_out: String(r.check_out || ""),
    absence: String(r.absence || ""),
    note: String(r.note || ""),
  };
}

function mapUser(r: Row): AppUser {
  const username = String(r.username || "").trim();
  const fallbackLevel: UserLevel =
    String(r.id || "") === "U-admin" || username.toLowerCase() === "admin"
      ? "superuser"
      : "teknisi";
  const rawLevel = String(r.level || fallbackLevel).trim().toLowerCase();
  return {
    id: String(r.id || ""),
    username,
    password: String(r.password || ""),
    name: String(r.name || "").trim(),
    email: String(r.email || "").trim(),
    phone: String(r.phone || "").trim(),
    photo_name: String(r.photo_name || "").trim(),
    level: USER_LEVELS.includes(rawLevel as UserLevel)
      ? (rawLevel as UserLevel)
      : fallbackLevel,
    shift_id: String(r.shift_id || "").trim(),
    active: String(r.active || "1") === "0" ? "0" : "1",
    created_at: String(r.created_at || ""),
  };
}

function userToRow(u: AppUser): Row {
  return { ...u };
}

function toPublicUser(u: AppUser): AppUserPublic {
  const { password: _password, ...rest } = u;
  return {
    ...rest,
    photo_url: userPhotoPublicUrl(rest.photo_name),
  };
}

function techToRow(t: Technician): Row {
  return { ...t };
}

function jobToRow(j: Job): Row {
  const photos = parseJobPhotos(j.photos, j.photo_name);
  return {
    ...j,
    total_paused_sec: j.total_paused_sec,
    estimated_minutes: j.estimated_minutes,
    photo_name: photos[0]?.name || "",
    photos: serializeJobPhotos(photos),
  };
}

export function parsePlanTechnicianIds(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((v) => String(v || "").trim()).filter(Boolean);
  }
  const s = String(raw || "").trim();
  if (!s) return [];
  try {
    const parsed = JSON.parse(s) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.map((v) => String(v || "").trim()).filter(Boolean);
    }
  } catch {
    /* fall through */
  }
  return s
    .split(/[,;\s]+/)
    .map((v) => v.trim())
    .filter(Boolean);
}

export function serializePlanTechnicianIds(ids: unknown): string {
  const list = parsePlanTechnicianIds(ids);
  return list.length ? JSON.stringify(list) : "";
}

/** Short code for Hadir header (Crew B → B). */
function shortShiftCode(label: string): string {
  const s = String(label || "").trim();
  if (!s) return "";
  const crew = s.match(/\bcrew\s*([A-Za-z0-9]+)\b/i);
  if (crew?.[1]) return crew[1].toUpperCase();
  if (s.length <= 4) return s.toUpperCase();
  return s;
}

/** Controlling foreman: Delegasi if set, otherwise Penugas. */
function controllingForemanUserId(job: {
  delegated_to_user_id?: string;
  assigned_by_user_id?: string;
}): string {
  const delegated = String(job.delegated_to_user_id || "").trim();
  if (delegated) return delegated;
  return String(job.assigned_by_user_id || "").trim();
}

/**
 * Next Crew snapshot: all technicians under the job's controlling foreman.
 * If `explicit` is provided, validate against master techs instead.
 */
function nextCrewIdsForJob(
  job: { delegated_to_user_id?: string; assigned_by_user_id?: string },
  techs: Technician[],
  explicit?: string[] | null
): string[] {
  const valid = new Set(techs.map((t) => t.id));
  if (explicit != null) {
    return parsePlanTechnicianIds(explicit).filter((id) => valid.has(id));
  }
  const foreman = controllingForemanUserId(job);
  if (!foreman) return [];
  return techs
    .filter((t) => String(t.superior_user_id || "").trim() === foreman)
    .map((t) => t.id);
}

/** Prev M/P snapshot: explicit list, else current job assignees. */
function prevMpIdsForJob(
  jobId: string,
  assignees: JobAssignee[],
  techs: Technician[],
  explicit?: string[] | null
): string[] {
  const valid = new Set(techs.map((t) => t.id));
  if (explicit != null) {
    return parsePlanTechnicianIds(explicit).filter((id) => valid.has(id));
  }
  const ids: string[] = [];
  for (const a of assignees) {
    if (a.job_id !== jobId) continue;
    const id = String(a.technician_id || "").trim();
    if (id && valid.has(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

function stepToRow(s: JobStep): Row {
  return {
    ...s,
    order: s.order,
    duration_sec: s.duration_sec,
    std_minutes: Number(s.std_minutes || 0),
    technician_ids: serializeStepTechnicianIds(s.technician_ids),
    note: String(s.note || ""),
    notes: serializeStepNotes(hydrateStepNotes(s)),
    photo_name: String(s.photo_name || ""),
    photos: serializeStepPhotos(parseStepPhotos(s.photos, s.photo_name)),
    note_updated_by_user_id: String(s.note_updated_by_user_id || ""),
    note_updated_by_name: String(s.note_updated_by_name || ""),
    note_updated_at: String(s.note_updated_at || ""),
    photo_updated_by_user_id: String(s.photo_updated_by_user_id || ""),
    photo_updated_by_name: String(s.photo_updated_by_name || ""),
    photo_updated_at: String(s.photo_updated_at || ""),
  };
}

function handoverToRow(h: JobHandover): Row {
  return {
    ...h,
    order: h.order,
    shift_date: normalizeShiftDate(h.shift_date),
    progress_text: String(h.progress_text || ""),
    handover_text: String(h.handover_text || ""),
    plan_technician_ids: serializePlanTechnicianIds(h.plan_technician_ids),
    next_crew_technician_ids: serializePlanTechnicianIds(
      h.next_crew_technician_ids
    ),
    now_crew_technician_ids: serializePlanTechnicianIds(
      h.now_crew_technician_ids
    ),
    prev_mp_technician_ids: serializePlanTechnicianIds(h.prev_mp_technician_ids),
    header_shift_code: String(h.header_shift_code || "").trim(),
    header_next_shift_code: String(h.header_next_shift_code || "").trim(),
    header_period: String(h.header_period || "").trim(),
  };
}

function partLoanToRow(p: JobPartLoan): Row {
  return { ...p, order: p.order };
}

function eventToRow(e: JobEvent): Row {
  return { ...e };
}

function auditToRow(a: AuditLogEntry): Row {
  return { ...a };
}

function assigneeToRow(a: JobAssignee): Row {
  return { ...a };
}

function unitToRow(u: Unit): Row {
  return { ...u };
}

function attendanceToRow(a: Attendance): Row {
  return { ...a };
}

function unitLabel(u: Unit): string {
  return u.name ? `${u.code} — ${u.name}` : u.code;
}

/** SMU meter reading — non-negative decimal, 2 places. */
function parseSmu(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 100) / 100;
}

const TECH_HEADERS = [
  "id",
  "name",
  "sn",
  "badge_id",
  "email",
  "status",
  "current_job_id",
  "phone",
  "superior_user_id",
  "superior_user_name",
  "user_id",
];
const UNIT_HEADERS = ["id", "code", "name", "serial_number", "active"];
const JOB_HEADERS = [
  "id",
  "title",
  "priority",
  "unit",
  "unit_id",
  "customer",
  "customer_id",
  "smu",
  "arrived_at",
  "promise_at",
  "est_revision_at",
  "release_at",
  "description",
  "status",
  "technician_id",
  "template_id",
  "created_at",
  "started_at",
  "completed_at",
  "paused_at",
  "total_paused_sec",
  "estimated_minutes",
  "assigned_by_user_id",
  "assigned_by_user_name",
  "assigned_by_user_level",
  "delegated_to_user_id",
  "delegated_to_user_name",
  "delegated_at",
  "delegated_by_user_id",
  "photo_name",
  "photos",
];
const ASSIGNEE_HEADERS = ["id", "job_id", "technician_id", "assigned_at", "is_lead"];
const STEP_HEADERS = [
  "id",
  "job_id",
  "name",
  "order",
  "status",
  "started_at",
  "completed_at",
  "duration_sec",
  "std_minutes",
  "technician_ids",
  "note",
  "notes",
  "photo_name",
  "photos",
  "note_updated_by_user_id",
  "note_updated_by_name",
  "note_updated_at",
  "photo_updated_by_user_id",
  "photo_updated_by_name",
  "photo_updated_at",
];
const HANDOVER_HEADERS = [
  "id",
  "job_id",
  "order",
  "title",
  "shift_date",
  "from_name",
  "from_user_id",
  "from_shift_name",
  "to_name",
  "to_user_id",
  "to_shift_name",
  "done",
  "note",
  "progress_text",
  "handover_text",
  "plan_technician_ids",
  "next_crew_technician_ids",
  "now_crew_technician_ids",
  "prev_mp_technician_ids",
  "header_shift_code",
  "header_next_shift_code",
  "header_period",
  "user_id",
  "user_name",
  "updated_at",
];
const PART_LOAN_HEADERS = [
  "id",
  "job_id",
  "order",
  "part_name",
  "status",
  "note",
  "user_id",
  "user_name",
  "updated_at",
];
const EVENT_HEADERS = [
  "id",
  "job_id",
  "type",
  "note",
  "created_at",
  "user_id",
  "user_name",
  "user_level",
];
const AUDIT_HEADERS = [
  "id",
  "at",
  "user_id",
  "user_name",
  "user_level",
  "action",
  "entity",
  "entity_id",
  "detail",
];
const ATTENDANCE_HEADERS = [
  "id",
  "date",
  "technician_id",
  "technician_name",
  "pernr",
  "status",
  "dws",
  "check_in",
  "check_out",
  "absence",
  "note",
];
const USER_HEADERS = [
  "id",
  "username",
  "password",
  "name",
  "email",
  "phone",
  "photo_name",
  "level",
  "shift_id",
  "active",
  "created_at",
];

function readUsers(wb: MysqlWorkbook): AppUser[] {
  return readRows(getSheet(wb, SHEETS.users))
    .map(mapUser)
    .filter((u) => u.id && u.username);
}

function technicianLoginUsername(sn: string): string {
  return sn.trim().replace(/\s+/g, "");
}

function newUserId(users: AppUser[]): string {
  for (let i = 0; i < 8; i++) {
    const id = `U-${uuidv4().slice(0, 8)}`;
    if (!users.some((u) => u.id === id)) return id;
  }
  return `U-${uuidv4()}`;
}

function stampStepEvidence(
  step: JobStep,
  kind: "note" | "photo",
  actor: AuditActor | null | undefined,
  technicianName?: string
) {
  const at = nowIso();
  const name = (technicianName || actor?.user_name || "").trim();
  const userId = actor?.user_id || "";
  if (kind === "note") {
    step.note_updated_at = at;
    step.note_updated_by_user_id = userId;
    step.note_updated_by_name = name;
  } else {
    step.photo_updated_at = at;
    step.photo_updated_by_user_id = userId;
    step.photo_updated_by_name = name;
  }
}

function updateNoteOnStep(
  step: JobStep,
  noteId: string | undefined,
  rawNote: string | undefined,
  actor: AuditActor | null | undefined
): boolean {
  const id = String(noteId || "").trim();
  const body = String(rawNote ?? "").trim();
  if (!id || !body) return false;
  const before = hydrateStepNotes(step);
  const current = before.find((n) => n.id === id);
  if (!current) throw new Error("Catatan step tidak ditemukan");
  if (current.body === body) return false;
  const next = withUpdatedStepNote(step, {
    id,
    body,
    edited_by_user_id: actor?.user_id || "",
    edited_by_name: actor?.user_name || "",
  });
  step.notes = next.notes;
  step.note = next.note;
  step.note_updated_by_user_id = next.note_updated_by_user_id;
  step.note_updated_by_name = next.note_updated_by_name;
  step.note_updated_at = next.note_updated_at;
  return true;
}

function appendNoteToStep(
  step: JobStep,
  rawNote: string | undefined,
  actor: AuditActor | null | undefined,
  technicianName?: string,
  noteId?: string,
  file?: { id?: string; name?: string; original_name?: string }
): boolean {
  const body = String(rawNote ?? "").trim();
  if (!body) return false;
  const before = hydrateStepNotes(step);
  const next = withAppendedStepNote(step, {
    id: noteId,
    body,
    user_id: actor?.user_id || "",
    user_name: (technicianName || actor?.user_name || "").trim(),
    file_id: file?.id,
    file_name: file?.name,
    file_original_name: file?.original_name,
  });
  step.notes = next.notes;
  step.note = next.note;
  step.note_updated_by_user_id = next.note_updated_by_user_id;
  step.note_updated_by_name = next.note_updated_by_name;
  step.note_updated_at = next.note_updated_at;
  return hydrateStepNotes(step).length > before.length;
}

async function applyIncomingStepNotePdf(
  step: JobStep,
  noteId: string,
  payload: {
    file_base64?: string;
    file_mime?: string;
    file_name?: string;
    remove_file?: boolean;
  } | undefined,
  actor: AuditActor | null | undefined
): Promise<boolean> {
  const id = String(noteId || "").trim();
  if (!id) return false;
  const notes = hydrateStepNotes(step);
  const current = notes.find((n) => n.id === id);
  if (!current) return false;
  const raw = String(payload?.file_base64 || "").trim();
  if (payload?.remove_file) {
    if (!current.file_id && !current.file_name) return false;
    await deleteStepNotePdf(current);
    const next = withUpdatedStepNote(step, {
      id,
      body: current.body,
      remove_file: true,
      edited_by_user_id: actor?.user_id || "",
      edited_by_name: actor?.user_name || "",
    });
    step.notes = next.notes;
    step.note = next.note;
    step.note_updated_by_user_id = next.note_updated_by_user_id;
    step.note_updated_by_name = next.note_updated_by_name;
    step.note_updated_at = next.note_updated_at;
    return true;
  }
  if (!raw) return false;
  if (current.file_name || current.file_id) {
    await deleteStepNotePdf(current);
  }
  const saved = await saveStepNotePdfFromBase64(
    id,
    raw,
    payload?.file_mime,
    payload?.file_name
  );
  const next = withUpdatedStepNote(step, {
    id,
    body: current.body,
    file_id: saved.id,
    file_name: saved.name,
    file_original_name: saved.original_name,
    edited_by_user_id: actor?.user_id || "",
    edited_by_name: actor?.user_name || "",
  });
  step.notes = next.notes;
  step.note = next.note;
  step.note_updated_by_user_id = next.note_updated_by_user_id;
  step.note_updated_by_name = next.note_updated_by_name;
  step.note_updated_at = next.note_updated_at;
  return true;
}

async function ensureTechnicianLoginUser(
  techs: Technician[],
  users: AppUser[],
  tech: Technician,
  opts?: { previousSn?: string; throwOnSkip?: boolean; reactivate?: boolean }
): Promise<boolean> {
  const username = technicianLoginUsername(tech.sn);
  const badge = String(tech.badge_id || "").trim();
  if (!username) {
    if (opts?.throwOnSkip) throw new Error("SN/Pernr wajib untuk akun login");
    return false;
  }

  const persistLinked = (user: AppUser) => {
    user.name = tech.name;
    user.email = tech.email || user.email;
    user.phone = tech.phone || user.phone;
    if (opts?.throwOnSkip || opts?.reactivate) user.active = "1";
    tech.user_id = user.id;
  };

  if (tech.user_id) {
    const linked = users.find((u) => u.id === tech.user_id);
    if (linked) {
      persistLinked(linked);
      const prevSn = opts?.previousSn
        ? technicianLoginUsername(opts.previousSn)
        : "";
      if (
        prevSn &&
        linked.username.toLowerCase() === prevSn.toLowerCase() &&
        username.toLowerCase() !== linked.username.toLowerCase()
      ) {
        const clash = users.find(
          (u) =>
            u.id !== linked.id &&
            u.username.toLowerCase() === username.toLowerCase()
        );
        if (clash) {
          throw new Error(
            `Username "${username}" sudah dipakai akun ${clash.username}`
          );
        }
        linked.username = username;
      }
      return true;
    }
    tech.user_id = "";
  }

  const existing = users.find(
    (u) => u.username.toLowerCase() === username.toLowerCase()
  );
  if (existing) {
    const other = techs.find(
      (t) => t.id !== tech.id && t.user_id === existing.id
    );
    if (other) {
      const msg = `Username "${username}" sudah tertaut ke teknisi ${other.name}`;
      if (opts?.throwOnSkip) throw new Error(msg);
      return false;
    }
    if (existing.level !== "teknisi") {
      const msg = `Tidak bisa buat akun login: username "${username}" sudah dipakai akun ${existing.level}`;
      if (opts?.throwOnSkip) throw new Error(msg);
      return false;
    }
    persistLinked(existing);
    return true;
  }

  if (!badge) {
    if (opts?.throwOnSkip) {
      throw new Error("Badge ID wajib untuk password awal akun login");
    }
    return false;
  }

  const user: AppUser = {
    id: newUserId(users),
    username,
    password: await hashPassword(badge),
    name: tech.name,
    email: tech.email || "",
    phone: tech.phone || "",
    photo_name: "",
    level: "teknisi",
    shift_id: "",
    active: "1",
    created_at: nowIso(),
  };
  users.push(user);
  tech.user_id = user.id;
  return true;
}

let technicianLoginsBackfilled = false;

async function backfillTechnicianLogins(
  wb: MysqlWorkbook,
  techs: Technician[]
): Promise<boolean> {
  if (technicianLoginsBackfilled) return false;
  const users = readUsers(wb);
  let changed = false;
  for (const tech of techs) {
    if (await ensureTechnicianLoginUser(techs, users, tech)) changed = true;
  }
  technicianLoginsBackfilled = true;
  if (!changed) return false;
  writeSheet(wb, SHEETS.technicians, TECH_HEADERS, techs.map(techToRow));
  writeSheet(wb, SHEETS.users, USER_HEADERS, users.map(userToRow));
  return true;
}

/** Rename Technicians.skill → sn in workbook if still on old header. */
function migrateTechnicianSnColumn(wb: MysqlWorkbook): boolean {
  const ws = getSheet(wb, SHEETS.technicians);
  const headerRow = ws.getRow(1);
  let hasSkill = false;
  let hasSn = false;
  headerRow.eachCell((cell) => {
    const h = cellStr(cell.value).trim().toLowerCase();
    if (h === "skill") hasSkill = true;
    if (h === "sn") hasSn = true;
  });
  if (!hasSkill || hasSn) return false;
  const techs = readRows(ws).map(mapTechnician).filter((t) => t.id);
  writeSheet(wb, SHEETS.technicians, TECH_HEADERS, techs.map(techToRow));
  return true;
}

/** Ensure Units.serial_number column exists in workbook. */
function migrateUnitSerialNumberColumn(wb: MysqlWorkbook): boolean {
  const ws = getSheet(wb, SHEETS.units);
  const headerRow = ws.getRow(1);
  let hasSerial = false;
  headerRow.eachCell((cell) => {
    const h = cellStr(cell.value).trim().toLowerCase();
    if (h === "serial_number") hasSerial = true;
  });
  if (hasSerial) return false;
  const jobs = readRows(getSheet(wb, SHEETS.jobs)).map(mapJob);
  const units = loadUnits(wb, jobs);
  writeSheet(wb, SHEETS.units, UNIT_HEADERS, units.map(unitToRow));
  return true;
}

/** Ensure JobSteps.std_minutes column; backfill from template when missing. */
async function migrateJobStepStdMinutes(
  wb: MysqlWorkbook,
  jobs: Job[],
  steps: JobStep[]
): Promise<{ steps: JobStep[]; changed: boolean }> {
  const ws = getSheet(wb, SHEETS.steps);
  const headerRow = ws.getRow(1);
  let hasStd = false;
  headerRow.eachCell((cell) => {
    if (cellStr(cell.value).trim().toLowerCase() === "std_minutes") {
      hasStd = true;
    }
  });

  let changed = !hasStd;
  const next = steps.map((s) => ({
    ...s,
    std_minutes: Number(s.std_minutes || 0),
  }));

  for (const job of jobs) {
    if (!job.template_id) continue;
    const tpl = await getJobTemplate(job.template_id);
    if (!tpl?.steps?.length) continue;
    const tplSteps = tpl.steps.slice().sort((a, b) => a.order - b.order);
    for (const step of next.filter((s) => s.job_id === job.id)) {
      if (step.std_minutes > 0) continue;
      const match =
        tplSteps.find((t) => t.order === step.order) ||
        tplSteps[step.order - 1];
      if (match && Number(match.std_minutes || 0) > 0) {
        step.std_minutes = Number(match.std_minutes);
        changed = true;
      }
    }
  }

  if (changed) {
    writeSheet(wb, SHEETS.steps, STEP_HEADERS, next.map(stepToRow));
  }
  return { steps: next, changed };
}

function loadAuditLog(wb: MysqlWorkbook): AuditLogEntry[] {
  return readRows(getSheet(wb, SHEETS.audit))
    .map(mapAudit)
    .filter((a) => a.id && a.at);
}

function loadHandovers(wb: MysqlWorkbook): JobHandover[] {
  return readRows(getSheet(wb, SHEETS.handovers))
    .map(mapHandover)
    .filter((h) => h.id && h.job_id);
}

function loadPartLoans(wb: MysqlWorkbook): JobPartLoan[] {
  return readRows(getSheet(wb, SHEETS.partLoans))
    .map(mapPartLoan)
    .filter((p) => p.id && p.job_id);
}

function actorSlice(actor?: AuditActor | null): Pick<
  JobEvent,
  "user_id" | "user_name" | "user_level"
> {
  return {
    user_id: actor?.user_id || "",
    user_name: actor?.user_name || "",
    user_level: actor?.user_level || "",
  };
}

function makeJobEvent(
  jobId: string,
  type: JobEventType,
  note: string,
  actor?: AuditActor | null,
  at: string = nowIso()
): JobEvent {
  return {
    id: uuidv4(),
    job_id: jobId,
    type,
    note,
    created_at: at,
    ...actorSlice(actor),
  };
}

function makeAuditEntry(input: {
  action: string;
  entity: string;
  entity_id: string;
  detail: string;
  actor?: AuditActor | null;
  at?: string;
}): AuditLogEntry {
  return {
    id: uuidv4(),
    at: input.at || nowIso(),
    user_id: input.actor?.user_id || "",
    user_name: input.actor?.user_name || "",
    user_level: input.actor?.user_level || "",
    action: input.action,
    entity: input.entity,
    entity_id: input.entity_id,
    detail: input.detail,
  };
}

function formatActorLabel(actor?: AuditActor | null): string {
  if (!actor?.user_name && !actor?.user_id) return "";
  const who = actor.user_name || actor.user_id;
  return actor.user_level ? `${who} (${actor.user_level})` : who;
}

function buildJobChangeBundle(
  jobId: string,
  jobs: Job[],
  steps: JobStep[],
  assignees: JobAssignee[],
  handovers: JobHandover[],
  partLoans: JobPartLoan[],
  techs?: Technician[],
  extraTechIds: string[] = []
): JobChangeBundle {
  const job = jobs.find((j) => j.id === jobId) || null;
  const asg = assignees.filter((a) => a.job_id === jobId);
  const techIds = [
    ...asg.map((a) => a.technician_id),
    ...(job?.technician_id ? [job.technician_id] : []),
    ...extraTechIds,
  ];
  return {
    job: job ? { ...job } : null,
    steps: steps.filter((s) => s.job_id === jobId).map((s) => ({ ...s })),
    assignees: asg.map((a) => ({ ...a })),
    handovers: handovers.filter((h) => h.job_id === jobId).map((h) => ({ ...h })),
    part_loans: partLoans
      .filter((p) => p.job_id === jobId)
      .map((p) => ({ ...p })),
    technicians: techs ? techSnap(techs, [...new Set(techIds)]) : undefined,
  };
}

/** Ensure JobAssignees exists; migrate from Jobs.technician_id if empty. */
function loadAssignees(
  wb: MysqlWorkbook,
  jobs: Job[]
): JobAssignee[] {
  const ws = getSheet(wb, SHEETS.assignees);
  let assignees = readRows(ws).map(mapAssignee).filter((a) => a.job_id && a.technician_id);
  if (assignees.length === 0) {
    const now = nowIso();
    assignees = jobs
      .filter((j) => j.technician_id)
      .map((j) => ({
        id: uuidv4(),
        job_id: j.id,
        technician_id: j.technician_id,
        assigned_at: j.created_at || now,
        is_lead: "1",
      }));
  }
  return assignees;
}

function assigneesForJob(assignees: JobAssignee[], jobId: string): JobAssignee[] {
  return assignees
    .filter((a) => a.job_id === jobId)
    .sort((a, b) => {
      if (a.is_lead !== b.is_lead) return a.is_lead === "1" ? -1 : 1;
      return a.assigned_at.localeCompare(b.assigned_at);
    });
}

function handoverNotifySnapshot(
  wb: MysqlWorkbook,
  job: Job,
  assignees: JobAssignee[]
): HandoverNotifySnapshot {
  const techs = readRows(getSheet(wb, SHEETS.technicians)).map(mapTechnician);
  const assignedIds = assignedIdsFromAssignees(job, assignees);
  const steps = readRows(getSheet(wb, SHEETS.steps))
    .map(mapStep)
    .filter((s) => s.job_id === job.id)
    .sort((a, b) => a.order - b.order);
  const partLoans = loadPartLoans(wb)
    .filter((p) => p.job_id === job.id)
    .sort(
      (a, b) => a.order - b.order || a.updated_at.localeCompare(b.updated_at)
    );
  const handovers = loadHandovers(wb)
    .filter((h) => h.job_id === job.id)
    .sort(
      (a, b) => a.order - b.order || a.updated_at.localeCompare(b.updated_at)
    );
  return {
    technicianNames: technicianNamesByIds(assignedIds, techs),
    progressPct: calcProgressPct(steps),
    elapsedSec: calcElapsedSec(job),
    handovers,
    steps: steps.map((s) => {
      const names = technicianNamesByIds(
        displayStepTechnicianIds(s, assignedIds),
        techs
      );
      const elapsed =
        s.status === "done" || s.status === "in_progress"
          ? formatDuration(calcStepElapsedSec(s))
          : "";
      const notes = hydrateStepNotes(s);
      return {
        order: s.order,
        name: s.name,
        status: s.status,
        note: formatStepNotesPlain(notes) || s.note || "",
        notes: notes.map((n) => ({
          body: n.body,
          user_name: n.user_name,
          created_at: n.created_at,
          edited_by_name: n.edited_by_name,
        })),
        technicianNames: names,
        elapsedLabel: elapsed,
      };
    }),
    partLoans: partLoans.map((p) => ({
      order: p.order,
      part_name: p.part_name,
      status: p.status,
      note: p.note || "",
      user_name: p.user_name || "",
    })),
  };
}

function userDisplayLabel(u: AppUser): string {
  return (u.name || u.username).trim();
}

type HandoverParty = { user_id: string; name: string; phone: string };

function resolveHandoverParty(
  users: AppUser[],
  user_id?: string,
  name?: string
): HandoverParty {
  const id = String(user_id || "").trim();
  const label = String(name || "").trim();
  const active = users.filter((u) => u.active === "1");
  if (id) {
    const u = active.find((x) => x.id === id);
    if (u) {
      return {
        user_id: u.id,
        name: userDisplayLabel(u).slice(0, 255),
        phone: u.phone || "",
      };
    }
  }
  if (label) {
    const needle = label.toLowerCase();
    const matches = active.filter((u) => {
      if (u.level !== "foreman" && u.level !== "teknisi") return false;
      const display = userDisplayLabel(u).toLowerCase();
      return display === needle || u.username.toLowerCase() === needle;
    });
    if (matches.length === 1) {
      const u = matches[0];
      return {
        user_id: u.id,
        name: userDisplayLabel(u).slice(0, 255),
        phone: u.phone || "",
      };
    }
    return { user_id: "", name: label.slice(0, 255), phone: "" };
  }
  return { user_id: "", name: "", phone: "" };
}

function resolveHandoverRecipient(
  users: AppUser[],
  to_user_id?: string,
  to_name?: string
): { to_user_id: string; to_name: string; phone: string } {
  const party = resolveHandoverParty(users, to_user_id, to_name);
  return { to_user_id: party.user_id, to_name: party.name, phone: party.phone };
}

/** Master Shift display name for a user (empty if unset / unknown). */
function shiftNameForUserId(
  users: AppUser[],
  userId: string,
  shifts: Shift[]
): string {
  const id = String(userId || "").trim();
  if (!id) return "";
  const u = users.find((x) => x.id === id);
  const shiftId = String(u?.shift_id || "").trim();
  if (!shiftId) return "";
  const s = shifts.find((x) => x.id === shiftId);
  return s ? shiftLabel(s) : "";
}

function loadUnits(wb: MysqlWorkbook, jobs: Job[]): Unit[] {
  const ws = getSheet(wb, SHEETS.units);
  let units = readRows(ws).map(mapUnit).filter((u) => u.id && u.code);
  if (units.length === 0) {
    const seen = new Set<string>();
    jobs.forEach((j) => {
      const label = j.unit.trim();
      if (!label || seen.has(label)) return;
      seen.add(label);
      const id = uuidv4();
      units.push({
        id,
        code: label.split(/\s+/)[0] || label,
        name: label,
        serial_number: "",
        active: "1",
      });
      if (!j.unit_id) j.unit_id = id;
    });
  }
  return units;
}

function releaseTechsFromJob(techs: Technician[], jobId: string) {
  techs.forEach((t) => {
    if (t.current_job_id === jobId) {
      t.status = "available";
      t.current_job_id = "";
    }
  });
}

function enrichJob(
  job: Job,
  techs: Technician[],
  steps: JobStep[],
  events: JobEvent[],
  assignees: JobAssignee[] = [],
  handovers: JobHandover[] = [],
  partLoans: JobPartLoan[] = []
): JobWithDetails {
  const jobSteps = steps
    .filter((s) => s.job_id === job.id)
    .sort((a, b) => a.order - b.order);
  const jobEvents = events
    .filter((e) => e.job_id === job.id)
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
  const jobHandovers = handovers
    .filter((h) => h.job_id === job.id)
    .sort((a, b) => a.order - b.order || a.updated_at.localeCompare(b.updated_at));
  const jobPartLoans = partLoans
    .filter((p) => p.job_id === job.id)
    .sort((a, b) => a.order - b.order || a.updated_at.localeCompare(b.updated_at));

  let jobAssigneeRows = assigneesForJob(assignees, job.id);
  if (jobAssigneeRows.length === 0 && job.technician_id) {
    jobAssigneeRows = [
      {
        id: "",
        job_id: job.id,
        technician_id: job.technician_id,
        assigned_at: job.created_at,
        is_lead: "1",
      },
    ];
  }

  const technicians = jobAssigneeRows
    .map((a) => techs.find((t) => t.id === a.technician_id))
    .filter((t): t is Technician => Boolean(t));

  const technician =
    technicians.find((t) => t.id === job.technician_id) || technicians[0] || null;
  const current_steps = jobSteps.filter((s) => s.status === "in_progress");
  const current_step = current_steps[0] || null;
  const indexIds = new Set<string>();
  for (const t of technicians) indexIds.add(t.id);
  if (job.technician_id) indexIds.add(job.technician_id);
  for (const s of jobSteps) {
    for (const id of parseStepTechnicianIds(s.technician_ids)) {
      indexIds.add(id);
    }
  }
  const technician_index = techs.filter((t) => indexIds.has(t.id));
  return {
    ...job,
    technician,
    technicians,
    technician_index,
    steps: jobSteps,
    events: jobEvents,
    handovers: jobHandovers,
    part_loans: jobPartLoans,
    elapsed_sec: calcElapsedSec(job),
    progress_pct: calcProgressPct(jobSteps),
    current_step,
    current_steps,
  };
}

export async function getDashboard(): Promise<DashboardData> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    const techs = readRows(getSheet(wb, SHEETS.technicians)).map(mapTechnician);
    const jobs = readRows(getSheet(wb, SHEETS.jobs)).map(mapJob);
    let steps = readRows(getSheet(wb, SHEETS.steps)).map(mapStep);
    const events = readRows(getSheet(wb, SHEETS.events)).map(mapEvent);
    const assignees = loadAssignees(wb, jobs);
    const handovers = loadHandovers(wb);
    const partLoans = loadPartLoans(wb);
    const hadUnits = readRows(getSheet(wb, SHEETS.units)).length > 0;
    const units = loadUnits(wb, jobs);
    const techSnMigrated = migrateTechnicianSnColumn(wb);
    const unitSerialMigrated = migrateUnitSerialNumberColumn(wb);
    const stepStdMigrated = await migrateJobStepStdMinutes(wb, jobs, steps);
    steps = stepStdMigrated.steps;
    const techsFresh = techSnMigrated
      ? readRows(getSheet(wb, SHEETS.technicians)).map(mapTechnician)
      : techs;
    const loginBackfilled = await backfillTechnicianLogins(wb, techsFresh);
    if (
      (!hadUnits && units.length > 0) ||
      techSnMigrated ||
      unitSerialMigrated ||
      stepStdMigrated.changed ||
      loginBackfilled
    ) {
      if (!hadUnits && units.length > 0) {
        writeSheet(wb, SHEETS.units, UNIT_HEADERS, units.map(unitToRow));
        writeSheet(wb, SHEETS.jobs, JOB_HEADERS, jobs.map(jobToRow));
      }
      await saveWorkbook(wb);
    }
    void techsFresh;
    void events;
    void assignees;
    void handovers;
    void partLoans;

    const summary = await fetchDashboardSummary();

    return {
      technicians: [],
      units,
      jobs: [],
      completed_jobs: [],
      cancelled_jobs: [],
      attendance: readRows(getSheet(wb, SHEETS.attendance))
        .map(mapAttendance)
        .filter((a) => a.id && a.date)
        .sort((a, b) =>
          b.date.localeCompare(a.date) ||
          a.technician_name.localeCompare(b.technician_name)
        ),
      summary,
    };
  });
}

type JobStepCreateInput =
  | string
  | {
      id?: string;
      name: string;
      std_minutes?: number;
    };

function normalizeJobStepInputs(
  raw?: JobStepCreateInput[]
): Array<{ id?: string; name: string; std_minutes: number }> {
  if (!raw?.length) return [];
  return raw
    .map((item) => {
      if (typeof item === "string") {
        const name = item.trim();
        return name ? { name, std_minutes: 0 } : null;
      }
      const name = String(item?.name || "").trim();
      if (!name) return null;
      return {
        id: item.id ? String(item.id).trim() : undefined,
        name,
        std_minutes: Number(item.std_minutes || 0) || 0,
      };
    })
    .filter((row): row is { id?: string; name: string; std_minutes: number } =>
      Boolean(row)
    );
}

type JobPhotoPayload = {
  photo_base64?: string;
  thumb_base64?: string;
  photo_mime?: string;
  photo_name?: string;
};

async function applyIncomingJobPhoto(
  job: Job,
  payload?: {
    photo_base64?: string;
    thumb_base64?: string;
    photo_mime?: string;
    photo_name?: string;
    photos?: JobPhotoPayload[];
    remove_photo_ids?: string[];
  }
): Promise<boolean> {
  const incoming: JobPhotoPayload[] = [];
  if (Array.isArray(payload?.photos) && payload.photos.length) {
    incoming.push(...payload.photos);
  } else if (String(payload?.photo_base64 || "").trim()) {
    incoming.push({
      photo_base64: payload?.photo_base64,
      thumb_base64: payload?.thumb_base64,
      photo_mime: payload?.photo_mime,
      photo_name: payload?.photo_name,
    });
  }
  const removeIds = (payload?.remove_photo_ids || [])
    .map((id) => String(id || "").trim())
    .filter(Boolean);
  let current = parseJobPhotos(job.photos, job.photo_name);
  for (const id of removeIds) {
    const hit = current.find((p) => p.id === id);
    if (hit) await deleteOneJobPhoto(hit);
    current = current.filter((p) => p.id !== id);
  }
  for (const item of incoming) {
    const raw = String(item.photo_base64 || "").trim();
    if (!raw) continue;
    if (current.length >= MAX_JOB_PHOTOS) {
      throw new Error(`Maksimal ${MAX_JOB_PHOTOS} foto per job`);
    }
    current.push(
      await saveJobPhotoFromBase64(
        job.id,
        raw,
        item.photo_mime,
        item.photo_name,
        item.thumb_base64
      )
    );
  }
  const attached = attachJobPhotoUrl({
    ...job,
    photos: current,
    photo_name: current[0]?.name || "",
  });
  job.photos = attached.photos;
  job.photo_name = attached.photo_name;
  return incoming.length > 0 || removeIds.length > 0;
}

export async function createJob(input: {
  id?: string;
  title: string;
  priority?: string;
  unit_id: string;
  customer_id: string;
  smu?: number;
  arrived_at: string;
  promise_at?: string;
  est_revision_at?: string;
  release_at?: string;
  description?: string;
  estimated_minutes?: number;
  steps?: JobStepCreateInput[];
  template_id?: string;
  actor?: AuditActor | null;
  photo_base64?: string;
  thumb_base64?: string;
  photo_mime?: string;
  photo_name?: string;
  photos?: JobPhotoPayload[];
  remove_photo_ids?: string[];
}): Promise<JobWithDetails> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    const jobs = readRows(getSheet(wb, SHEETS.jobs)).map(mapJob);
    const steps = readRows(getSheet(wb, SHEETS.steps)).map(mapStep);
    const events = readRows(getSheet(wb, SHEETS.events)).map(mapEvent);
    const audits = loadAuditLog(wb);
    const techs = readRows(getSheet(wb, SHEETS.technicians)).map(mapTechnician);
    const units = loadUnits(wb, jobs);
    const assignees = loadAssignees(wb, jobs);
    const handovers = loadHandovers(wb);
    const partLoans = loadPartLoans(wb);

    const requestedId = String(input.id || "").trim();
    if (requestedId) {
      const existing = jobs.find((j) => j.id === requestedId);
      if (existing) {
        return enrichJob(
          existing,
          techs,
          steps,
          events,
          assignees,
          handovers,
          partLoans
        );
      }
    }

    const unit = units.find((u) => u.id === input.unit_id && u.active === "1");
    if (!unit) throw new Error("Unit tidak ditemukan / nonaktif");
    const customer = await assertCustomerForWrite(input.customer_id);
    const arrivedAt = String(input.arrived_at || "").trim();
    if (!arrivedAt) throw new Error("Arrived Date & Time wajib diisi");

    const templateId = input.template_id ? String(input.template_id).trim() : "";
    const template = templateId ? await getJobTemplate(templateId) : null;
    if (templateId && !template) {
      throw new Error("Template job tidak ditemukan");
    }

    const clientSteps = normalizeJobStepInputs(input.steps);
    const fromTemplate = template ? stepsFromTemplate(template) : [];
    const stepDefs =
      clientSteps.length > 0
        ? clientSteps.map((step, i) => ({
            id: step.id,
            name: step.name,
            std_minutes: step.std_minutes || fromTemplate[i]?.std_minutes || 0,
          }))
        : fromTemplate.length > 0
          ? fromTemplate
          : ["Diagnosis", "Perbaikan", "Test & QC"].map((name) => ({
              name,
              std_minutes: 0,
            }));

    const estimated =
      template?.std_minutes ||
      input.estimated_minutes ||
      60;

    const id =
      requestedId ||
      `J${String(jobs.length + 1).padStart(2, "0")}-${uuidv4().slice(0, 4)}`;
    const created_at = nowIso();
    const job: Job = {
      id,
      title: input.title,
      priority: await assertJobPriorityForWrite(input.priority),
      unit: unitLabel(unit),
      unit_id: unit.id,
      customer: customerLabel(customer),
      customer_id: customer.id,
      smu: parseSmu(input.smu),
      arrived_at: arrivedAt,
      promise_at: String(input.promise_at || "").trim(),
      est_revision_at: String(input.est_revision_at || "").trim(),
      release_at: String(input.release_at || "").trim(),
      description: input.description || "",
      status: "queued",
      technician_id: "",
      template_id: template?.id || "",
      created_at,
      started_at: "",
      completed_at: "",
      paused_at: "",
      total_paused_sec: 0,
      estimated_minutes: estimated,
      photo_name: "",
      photos: [],
    };
    await applyIncomingJobPhoto(job, input);
    jobs.push(job);

    stepDefs.forEach((def, i) => {
      steps.push({
        id:
          "id" in def && typeof def.id === "string" && def.id
            ? def.id
            : uuidv4(),
        job_id: id,
        name: def.name,
        order: i + 1,
        status: "pending",
        started_at: "",
        completed_at: "",
        duration_sec: 0,
        std_minutes: Number(def.std_minutes || 0),
        note: "",
        photo_name: "",
        photos: [],
      });
    });

    const note = template
      ? `Job dibuat dari template ${template.name}`
      : "Job dibuat";
    const who = formatActorLabel(input.actor);
    events.push(
      makeJobEvent(
        id,
        "created",
        who ? `${note} · oleh ${who}` : note,
        input.actor,
        created_at
      )
    );
    audits.push(
      makeAuditEntry({
        action: "create",
        entity: "job",
        entity_id: id,
        detail: `${job.title} · ${job.unit} · ${stepDefs.length} steps`,
        actor: input.actor,
        at: created_at,
      })
    );

    writeSheet(wb, SHEETS.jobs, JOB_HEADERS, jobs.map(jobToRow));
    writeSheet(wb, SHEETS.steps, STEP_HEADERS, steps.map(stepToRow));
    writeSheet(wb, SHEETS.events, EVENT_HEADERS, events.map(eventToRow));
    writeSheet(wb, SHEETS.audit, AUDIT_HEADERS, audits.map(auditToRow));
    await appendJobChangeBackup({
      action: "create",
      entity: "job",
      entity_id: id,
      job_id: id,
      summary: `Buat job ${job.title} · ${job.unit}`,
      before: null,
      after: buildJobChangeBundle(
        id,
        jobs,
        steps,
        [],
        [],
        [],
        techs
      ),
      actor: input.actor,
      at: created_at,
    });
    await saveWorkbook(wb);
    return enrichJob(job, techs, steps, events, []);
  });
}

export async function updateJob(
  jobId: string,
  input: {
    title: string;
    priority?: string;
    unit_id: string;
    customer_id: string;
    smu?: number;
    arrived_at: string;
    promise_at?: string;
    est_revision_at?: string;
    release_at?: string;
    description?: string;
    estimated_minutes?: number;
    steps?: string[];
    actor?: AuditActor | null;
    photo_base64?: string;
    thumb_base64?: string;
    photo_mime?: string;
    photo_name?: string;
    photos?: JobPhotoPayload[];
    remove_photo_ids?: string[];
  }
): Promise<JobWithDetails> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    const jobs = readRows(getSheet(wb, SHEETS.jobs)).map(mapJob);
    let steps = readRows(getSheet(wb, SHEETS.steps)).map(mapStep);
    const events = readRows(getSheet(wb, SHEETS.events)).map(mapEvent);
    const audits = loadAuditLog(wb);
    const techs = readRows(getSheet(wb, SHEETS.technicians)).map(mapTechnician);
    const assignees = loadAssignees(wb, jobs);
    const units = loadUnits(wb, jobs);

    const job = jobs.find((j) => j.id === jobId);
    if (!job) throw new Error("Job not found");

    const assigneeCount = assigneesForJob(assignees, jobId).length;
    assertJobManagePermission(job, input.actor, assigneeCount);

    const handoversBefore = loadHandovers(wb);
    const partLoansBefore = loadPartLoans(wb);
    const beforeBundle = buildJobChangeBundle(
      jobId,
      jobs,
      steps,
      assignees,
      handoversBefore,
      partLoansBefore,
      techs
    );

    const title = input.title.trim();
    if (!title || !input.unit_id) throw new Error("title dan unit wajib diisi");
    const arrivedAt = String(input.arrived_at || "").trim();
    if (!arrivedAt) throw new Error("Arrived Date & Time wajib diisi");

    const unit = units.find((u) => u.id === input.unit_id);
    if (!unit) throw new Error("Unit tidak ditemukan");
    if (unit.active !== "1" && unit.id !== job.unit_id) {
      throw new Error("Unit nonaktif");
    }
    const customer = await assertCustomerForWrite(
      input.customer_id,
      job.customer_id
    );

    job.title = title;
    job.priority = await assertJobPriorityForWrite(input.priority, job.priority);
    job.unit_id = unit.id;
    job.unit = unitLabel(unit);
    job.customer_id = customer.id;
    job.customer = customerLabel(customer);
    job.smu = parseSmu(input.smu);
    job.arrived_at = arrivedAt;
    job.promise_at = String(input.promise_at || "").trim();
    job.est_revision_at = String(input.est_revision_at || "").trim();
    job.release_at = String(input.release_at || "").trim();
    job.description = input.description?.trim() || "";
    job.estimated_minutes = input.estimated_minutes || job.estimated_minutes || 60;
    await applyIncomingJobPhoto(job, input);

    const canRewriteSteps = ["queued", "assigned"].includes(job.status);
    if (canRewriteSteps && input.steps && input.steps.length > 0) {
      const tpl = job.template_id ? await getJobTemplate(job.template_id) : null;
      const tplSteps = tpl ? stepsFromTemplate(tpl) : [];
      const previous = steps.filter((s) => s.job_id === jobId);
      for (const old of previous) {
        await deleteStepPhotoFiles(old.id, old.photos || old.photo_name);
      }
      steps = steps.filter((s) => s.job_id !== jobId);
      input.steps.forEach((name, i) => {
        const fromTpl = tplSteps.find((t) => t.name === name) || tplSteps[i];
        steps.push({
          id: uuidv4(),
          job_id: jobId,
          name,
          order: i + 1,
          status: "pending",
          started_at: "",
          completed_at: "",
          duration_sec: 0,
          std_minutes: Number(fromTpl?.std_minutes || 0),
          note: "",
          photo_name: "",
          photos: [],
        });
      });
    }

    const at = nowIso();
    const who = formatActorLabel(input.actor);
    events.push(
      makeJobEvent(
        jobId,
        "updated",
        who ? `Job diubah · oleh ${who}` : "Job diubah",
        input.actor,
        at
      )
    );
    audits.push(
      makeAuditEntry({
        action: "update",
        entity: "job",
        entity_id: jobId,
        detail: `${job.title} · ${job.unit}`,
        actor: input.actor,
        at,
      })
    );

    writeSheet(wb, SHEETS.jobs, JOB_HEADERS, jobs.map(jobToRow));
    writeSheet(wb, SHEETS.steps, STEP_HEADERS, steps.map(stepToRow));
    writeSheet(wb, SHEETS.events, EVENT_HEADERS, events.map(eventToRow));
    writeSheet(wb, SHEETS.audit, AUDIT_HEADERS, audits.map(auditToRow));
    await appendJobChangeBackup({
      action: "update",
      entity: "job",
      entity_id: jobId,
      job_id: jobId,
      summary: `Update job ${job.title} · ${job.unit}`,
      before: beforeBundle,
      after: buildJobChangeBundle(
        jobId,
        jobs,
        steps,
        assignees,
        handoversBefore,
        partLoansBefore,
        techs
      ),
      actor: input.actor,
      at,
    });
    await saveWorkbook(wb);
    return enrichJob(job, techs, steps, events, assignees);
  });
}

export async function deleteJob(
  jobId: string,
  actor?: AuditActor | null
): Promise<{ ok: true }> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    const techs = readRows(getSheet(wb, SHEETS.technicians)).map(mapTechnician);
    let jobs = readRows(getSheet(wb, SHEETS.jobs)).map(mapJob);
    let steps = readRows(getSheet(wb, SHEETS.steps)).map(mapStep);
    let events = readRows(getSheet(wb, SHEETS.events)).map(mapEvent);
    const audits = loadAuditLog(wb);
    let assignees = loadAssignees(wb, jobs);

    const job = jobs.find((j) => j.id === jobId);
    if (!job) throw new Error("Job not found");

    const at = nowIso();
    const jobSteps = steps.filter((s) => s.job_id === jobId);
    const jobEvents = events.filter((e) => e.job_id === jobId);
    const jobAssignees = assignees.filter((a) => a.job_id === jobId);
    assertJobManagePermission(
      job,
      actor,
      jobAssignees.length
    );
    let handovers = loadHandovers(wb);
    const jobHandovers = handovers.filter((h) => h.job_id === jobId);
    let partLoans = loadPartLoans(wb);
    const jobPartLoans = partLoans.filter((p) => p.job_id === jobId);

    await archiveDeletedJob({
      job,
      steps: jobSteps,
      events: jobEvents,
      assignees: jobAssignees,
      handovers: jobHandovers,
      part_loans: jobPartLoans,
      technicians: techs,
      actor,
      deleted_at: at,
    });

    const beforeBundle: JobChangeBundle = {
      job: { ...job },
      steps: jobSteps.map((s) => ({ ...s })),
      assignees: jobAssignees.map((a) => ({ ...a })),
      handovers: jobHandovers.map((h) => ({ ...h })),
      part_loans: jobPartLoans.map((p) => ({ ...p })),
      technicians: techSnap(
        techs,
        jobAssignees.map((a) => a.technician_id).concat(job.technician_id || "")
      ),
      meta: { archived_to: "deleted (database)" },
    };

    audits.push(
      makeAuditEntry({
        action: "delete",
        entity: "job",
        entity_id: jobId,
        detail: `${job.title} · ${job.unit} · status ${job.status} · archived to deleted (database)`,
        actor,
        at,
      })
    );

    releaseTechsFromJob(techs, jobId);
    jobs = jobs.filter((j) => j.id !== jobId);
    steps = steps.filter((s) => s.job_id !== jobId);
    events = events.filter((e) => e.job_id !== jobId);
    assignees = assignees.filter((a) => a.job_id !== jobId);
    handovers = handovers.filter((h) => h.job_id !== jobId);
    partLoans = partLoans.filter((p) => p.job_id !== jobId);

    writeSheet(wb, SHEETS.technicians, TECH_HEADERS, techs.map(techToRow));
    writeSheet(wb, SHEETS.jobs, JOB_HEADERS, jobs.map(jobToRow));
    writeSheet(wb, SHEETS.assignees, ASSIGNEE_HEADERS, assignees.map(assigneeToRow));
    writeSheet(wb, SHEETS.steps, STEP_HEADERS, steps.map(stepToRow));
    writeSheet(wb, SHEETS.events, EVENT_HEADERS, events.map(eventToRow));
    writeSheet(wb, SHEETS.handovers, HANDOVER_HEADERS, handovers.map(handoverToRow));
    writeSheet(wb, SHEETS.partLoans, PART_LOAN_HEADERS, partLoans.map(partLoanToRow));
    writeSheet(wb, SHEETS.audit, AUDIT_HEADERS, audits.map(auditToRow));
    await appendJobChangeBackup({
      action: "delete",
      entity: "job",
      entity_id: jobId,
      job_id: jobId,
      summary: `Hapus job ${job.title} · ${job.unit}`,
      before: beforeBundle,
      after: null,
      actor,
      at,
    });
    await saveWorkbook(wb);
    return { ok: true };
  });
}

function normalizeShiftDate(raw: unknown): string {
  const s = String(raw || "")
    .trim()
    .replace(" ", "T");
  const m = s.match(/^(\d{4}-\d{2}-\d{2})(?:T(\d{2}):(\d{2}))?/);
  if (!m) return "";
  if (m[2] != null) return `${m[1]}T${m[2]}:${m[3]}`;
  return m[1];
}

function defaultHandoverTitle(shiftDate: string): string {
  const label = String(shiftDate || "").replace("T", " ").trim();
  return label ? `Hand Over ${label}` : "Hand Over";
}

export async function createJobHandover(input: {
  id?: string;
  job_id: string;
  title?: string;
  shift_date?: string;
  from_name?: string;
  from_user_id?: string;
  to_name?: string;
  to_user_id?: string;
  note?: string;
  progress_text?: string;
  handover_text?: string;
  plan_technician_ids?: string[];
  next_crew_technician_ids?: string[];
  now_crew_technician_ids?: string[];
  prev_mp_technician_ids?: string[];
  header_shift_code?: string;
  header_next_shift_code?: string;
  header_period?: string;
  done?: boolean;
  actor?: AuditActor | null;
}): Promise<JobHandover> {
  const result = await withDbLock(async () => {
    const wb = await loadWorkbook();
    const jobs = readRows(getSheet(wb, SHEETS.jobs)).map(mapJob);
    const job = jobs.find((j) => j.id === input.job_id);
    if (!job) throw new Error("Job not found");
    if (!["assigned", "in_progress", "paused", "done"].includes(job.status)) {
      throw new Error(
        "Handover hanya untuk job assigned / in_progress / paused / done"
      );
    }
    const assignees = loadAssignees(wb, jobs);
    const techs = readRows(getSheet(wb, SHEETS.technicians)).map(mapTechnician);
    assertJobNotesWritePermission(job, input.actor, assignees, techs);
    const shift_date =
      normalizeShiftDate(input.shift_date) ||
      new Date().toISOString().slice(0, 10);
    const progress_text = String(input.progress_text || "").trim();
    const handover_text = String(input.handover_text || "").trim();
    if (!progress_text) throw new Error("Progress wajib diisi");
    if (!handover_text) throw new Error("Hand Over wajib diisi");
    const title =
      String(input.title || "").trim() || defaultHandoverTitle(shift_date);
    const validTech = new Set(techs.map((t) => t.id));
    const plan_technician_ids = parsePlanTechnicianIds(
      input.plan_technician_ids
    ).filter((id) => validTech.has(id));
    const next_crew_technician_ids = nextCrewIdsForJob(
      job,
      techs,
      input.next_crew_technician_ids !== undefined
        ? input.next_crew_technician_ids
        : null
    );
    const now_crew_technician_ids = nextCrewIdsForJob(
      job,
      techs,
      input.now_crew_technician_ids !== undefined
        ? input.now_crew_technician_ids
        : null
    );
    const prev_mp_technician_ids = prevMpIdsForJob(
      input.job_id,
      assignees,
      techs,
      input.prev_mp_technician_ids !== undefined
        ? input.prev_mp_technician_ids
        : null
    );

    const handovers = loadHandovers(wb);
    const audits = loadAuditLog(wb);
    const requestedId = String(input.id || "").trim();
    if (requestedId) {
      const existing = handovers.find((h) => h.id === requestedId);
      if (existing) return { row: existing, notify: false as const };
    }
    const forJob = handovers.filter((h) => h.job_id === input.job_id);
    const order =
      forJob.reduce((max, h) => Math.max(max, h.order), 0) + 1;
    const at = nowIso();
    const users = readUsers(wb);
    const shifts = await listShifts({ includeInactive: true });
    const recipient = resolveHandoverParty(
      users,
      input.to_user_id,
      input.to_name
    );
    let sender = resolveHandoverParty(
      users,
      input.from_user_id,
      input.from_name
    );
    if (!sender.user_id && !sender.name) {
      sender = resolveHandoverParty(
        users,
        input.actor?.user_id,
        input.actor?.user_name
      );
    }
    const from_shift_name = shiftNameForUserId(users, sender.user_id, shifts);
    const to_shift_name = shiftNameForUserId(users, recipient.user_id, shifts);
    const header_shift_code =
      String(input.header_shift_code || "").trim() ||
      shortShiftCode(from_shift_name);
    const header_next_shift_code =
      String(input.header_next_shift_code || "").trim() ||
      shortShiftCode(to_shift_name);
    const header_period = String(input.header_period || "").trim();
    const row: JobHandover = {
      id: requestedId || uuidv4(),
      job_id: input.job_id,
      order,
      title,
      shift_date,
      from_name: sender.name,
      from_user_id: sender.user_id,
      from_shift_name,
      to_name: recipient.name,
      to_user_id: recipient.user_id,
      to_shift_name,
      done: input.done ? "1" : "0",
      note: (input.note || "").trim(),
      progress_text,
      handover_text,
      plan_technician_ids,
      next_crew_technician_ids,
      now_crew_technician_ids,
      prev_mp_technician_ids,
      header_shift_code,
      header_next_shift_code,
      header_period,
      user_id: input.actor?.user_id || "",
      user_name: input.actor?.user_name || "",
      updated_at: at,
    };
    handovers.push(row);
    audits.push(
      makeAuditEntry({
        action: "handover_create",
        entity: "job_handover",
        entity_id: row.id,
        detail: `${job.title} · #${order} ${title}`,
        actor: input.actor,
        at,
      })
    );
    writeSheet(wb, SHEETS.handovers, HANDOVER_HEADERS, handovers.map(handoverToRow));
    writeSheet(wb, SHEETS.audit, AUDIT_HEADERS, audits.map(auditToRow));
    await appendJobChangeBackup({
      action: "create",
      entity: "job_handover",
      entity_id: row.id,
      job_id: input.job_id,
      summary: `Tambah handover #${order} ${title}`,
      before: null,
      after: { handover: { ...row }, job: { ...job } },
      actor: input.actor,
      at,
    });
    await saveWorkbook(wb);
    return {
      row,
      notify: true as const,
      job: { ...job },
      snapshot: handoverNotifySnapshot(wb, job, assignees),
      recipientPhone: recipient.phone,
    };
  });
  if (result.notify) {
    notifyHandoverWhatsApp({
      action: "create",
      job: result.job,
      handover: result.row,
      recipientPhone: result.recipientPhone,
      ...result.snapshot,
    });
  }
  return result.row;
}

export async function updateJobHandover(
  handoverId: string,
  input: {
    title?: string;
    shift_date?: string;
    from_name?: string;
    from_user_id?: string;
    to_name?: string;
    to_user_id?: string;
    note?: string;
    progress_text?: string;
    handover_text?: string;
    plan_technician_ids?: string[];
    next_crew_technician_ids?: string[];
    now_crew_technician_ids?: string[];
    prev_mp_technician_ids?: string[];
    header_shift_code?: string;
    header_next_shift_code?: string;
    header_period?: string;
    done?: boolean;
    actor?: AuditActor | null;
  }
): Promise<JobHandover> {
  const result = await withDbLock(async () => {
    const wb = await loadWorkbook();
    const jobs = readRows(getSheet(wb, SHEETS.jobs)).map(mapJob);
    const handovers = loadHandovers(wb);
    const audits = loadAuditLog(wb);
    const row = handovers.find((h) => h.id === handoverId);
    if (!row) throw new Error("Handover tidak ditemukan");
    const job = jobs.find((j) => j.id === row.job_id);
    if (!job) throw new Error("Job not found");
    if (!["assigned", "in_progress", "paused", "done"].includes(job.status)) {
      throw new Error(
        "Handover hanya bisa diubah pada job assigned / in_progress / paused / done"
      );
    }
    const assignees = loadAssignees(wb, jobs);
    const techs = readRows(getSheet(wb, SHEETS.technicians)).map(mapTechnician);
    assertJobNotesWritePermission(job, input.actor, assignees, techs);

    const beforeRow = {
      ...row,
      plan_technician_ids: [...(row.plan_technician_ids || [])],
      next_crew_technician_ids: [...(row.next_crew_technician_ids || [])],
      now_crew_technician_ids: [...(row.now_crew_technician_ids || [])],
      prev_mp_technician_ids: [...(row.prev_mp_technician_ids || [])],
    };

    if (input.shift_date !== undefined) {
      const shift_date = normalizeShiftDate(input.shift_date);
      if (!shift_date) throw new Error("Tanggal shift wajib diisi");
      row.shift_date = shift_date;
    }
    if (input.title !== undefined) {
      const title =
        input.title.trim() || defaultHandoverTitle(row.shift_date);
      row.title = title;
    }
    if (input.progress_text !== undefined) {
      const text = String(input.progress_text).trim();
      if (!text) throw new Error("Progress wajib diisi");
      row.progress_text = String(input.progress_text);
    }
    if (input.handover_text !== undefined) {
      const text = String(input.handover_text).trim();
      if (!text) throw new Error("Hand Over wajib diisi");
      row.handover_text = String(input.handover_text);
    }
    if (input.plan_technician_ids !== undefined) {
      const validTech = new Set(techs.map((t) => t.id));
      row.plan_technician_ids = parsePlanTechnicianIds(
        input.plan_technician_ids
      ).filter((id) => validTech.has(id));
    }
    // Refresh Next Crew snapshot on every save (foreman/crew can change per shift).
    row.next_crew_technician_ids = nextCrewIdsForJob(
      job,
      techs,
      input.next_crew_technician_ids !== undefined
        ? input.next_crew_technician_ids
        : null
    );
    row.now_crew_technician_ids = nextCrewIdsForJob(
      job,
      techs,
      input.now_crew_technician_ids !== undefined
        ? input.now_crew_technician_ids
        : null
    );
    if (input.prev_mp_technician_ids !== undefined) {
      row.prev_mp_technician_ids = prevMpIdsForJob(
        row.job_id,
        assignees,
        techs,
        input.prev_mp_technician_ids
      );
    } else if (!(row.prev_mp_technician_ids || []).length) {
      row.prev_mp_technician_ids = prevMpIdsForJob(
        row.job_id,
        assignees,
        techs,
        null
      );
    }
    if (input.header_shift_code !== undefined) {
      row.header_shift_code = String(input.header_shift_code || "").trim();
    }
    if (input.header_next_shift_code !== undefined) {
      row.header_next_shift_code = String(
        input.header_next_shift_code || ""
      ).trim();
    }
    if (input.header_period !== undefined) {
      row.header_period = String(input.header_period || "").trim();
    }
    const users = readUsers(wb);
    const shifts = await listShifts({ includeInactive: true });
    if (input.from_user_id !== undefined || input.from_name !== undefined) {
      const sender = resolveHandoverParty(
        users,
        input.from_user_id !== undefined ? input.from_user_id : row.from_user_id,
        input.from_name !== undefined ? input.from_name : row.from_name
      );
      row.from_user_id = sender.user_id;
      row.from_name = sender.name;
      row.from_shift_name = shiftNameForUserId(users, sender.user_id, shifts);
    }
    if (input.to_user_id !== undefined || input.to_name !== undefined) {
      const recipient = resolveHandoverParty(
        users,
        input.to_user_id !== undefined ? input.to_user_id : row.to_user_id,
        input.to_name !== undefined ? input.to_name : row.to_name
      );
      row.to_user_id = recipient.user_id;
      row.to_name = recipient.name;
      row.to_shift_name = shiftNameForUserId(users, recipient.user_id, shifts);
    }
    // Keep snapshots filled for legacy rows even when From/To were not edited.
    if (!String(row.from_shift_name || "").trim() && row.from_user_id) {
      row.from_shift_name = shiftNameForUserId(users, row.from_user_id, shifts);
    }
    if (!String(row.to_shift_name || "").trim() && row.to_user_id) {
      row.to_shift_name = shiftNameForUserId(users, row.to_user_id, shifts);
    }
    if (!String(row.header_shift_code || "").trim()) {
      row.header_shift_code = shortShiftCode(row.from_shift_name);
    }
    if (!String(row.header_next_shift_code || "").trim()) {
      row.header_next_shift_code = shortShiftCode(row.to_shift_name);
    }
    if (input.note !== undefined) row.note = input.note.trim();
    if (input.done !== undefined) row.done = input.done ? "1" : "0";
    row.user_id = input.actor?.user_id || row.user_id;
    row.user_name = input.actor?.user_name || row.user_name;
    row.updated_at = nowIso();

    audits.push(
      makeAuditEntry({
        action: "handover_update",
        entity: "job_handover",
        entity_id: row.id,
        detail: `${job.title} · #${row.order} ${row.title} · done=${row.done === "1" ? "Yes" : "No"}`,
        actor: input.actor,
      })
    );
    writeSheet(wb, SHEETS.handovers, HANDOVER_HEADERS, handovers.map(handoverToRow));
    writeSheet(wb, SHEETS.audit, AUDIT_HEADERS, audits.map(auditToRow));
    await appendJobChangeBackup({
      action: "update",
      entity: "job_handover",
      entity_id: row.id,
      job_id: row.job_id,
      summary: `Update handover #${row.order} ${row.title}`,
      before: { handover: beforeRow, job: { ...job } },
      after: { handover: { ...row }, job: { ...job } },
      actor: input.actor,
    });
    await saveWorkbook(wb);
    return {
      row: { ...row },
      previous: beforeRow,
      job: { ...job },
      snapshot: handoverNotifySnapshot(wb, job, assignees),
      recipientPhone: resolveHandoverRecipient(
        readUsers(wb),
        row.to_user_id,
        row.to_name
      ).phone,
    };
  });
  notifyHandoverWhatsApp({
    action: "update",
    job: result.job,
    handover: result.row,
    previous: result.previous,
    recipientPhone: result.recipientPhone,
    ...result.snapshot,
  });
  return result.row;
}

export async function deleteJobHandover(
  handoverId: string,
  actor?: AuditActor | null
): Promise<{ ok: true }> {
  const result = await withDbLock(async () => {
    const wb = await loadWorkbook();
    const jobs = readRows(getSheet(wb, SHEETS.jobs)).map(mapJob);
    let handovers = loadHandovers(wb);
    const audits = loadAuditLog(wb);
    const row = handovers.find((h) => h.id === handoverId);
    // Retry after a successful delete, or delete of a row that never synced.
    if (!row) {
      return {
        ok: true as const,
        job: null,
        handover: null,
        snapshot: null,
        recipientPhone: "",
      };
    }
    const job = jobs.find((j) => j.id === row.job_id);
    if (
      job &&
      !["assigned", "in_progress", "paused", "done"].includes(job.status)
    ) {
      throw new Error(
        "Handover hanya bisa dihapus pada job assigned / in_progress / paused / done"
      );
    }
    const assignees = job ? loadAssignees(wb, jobs) : [];
    if (job) {
      assertJobNotesDeletePermission(
        job,
        actor,
        assigneesForJob(assignees, job.id).length
      );
    }

    handovers = handovers.filter((h) => h.id !== handoverId);
    audits.push(
      makeAuditEntry({
        action: "handover_delete",
        entity: "job_handover",
        entity_id: handoverId,
        detail: `${job?.title || row.job_id} · #${row.order} ${row.title}`,
        actor,
      })
    );
    writeSheet(wb, SHEETS.handovers, HANDOVER_HEADERS, handovers.map(handoverToRow));
    writeSheet(wb, SHEETS.audit, AUDIT_HEADERS, audits.map(auditToRow));
    await appendJobChangeBackup({
      action: "delete",
      entity: "job_handover",
      entity_id: handoverId,
      job_id: row.job_id,
      summary: `Hapus handover #${row.order} ${row.title}`,
      before: { handover: { ...row }, job: job ? { ...job } : null },
      after: null,
      actor,
    });
    await saveWorkbook(wb);
    return {
      ok: true as const,
      job: job ? { ...job } : null,
      handover: { ...row },
      snapshot: job ? handoverNotifySnapshot(wb, job, assignees) : null,
      recipientPhone: job
        ? resolveHandoverRecipient(readUsers(wb), row.to_user_id, row.to_name)
            .phone
        : "",
    };
  });
  if (result.job && result.handover) {
    notifyHandoverWhatsApp({
      action: "delete",
      job: result.job,
      handover: result.handover,
      recipientPhone: result.recipientPhone,
      ...(result.snapshot || {}),
    });
  }
  return { ok: true };
}

export async function createJobPartLoan(input: {
  id?: string;
  job_id: string;
  part_name: string;
  note?: string;
  status?: PartLoanStatus;
  actor?: AuditActor | null;
}): Promise<JobPartLoan> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    const jobs = readRows(getSheet(wb, SHEETS.jobs)).map(mapJob);
    const job = jobs.find((j) => j.id === input.job_id);
    if (!job) throw new Error("Job not found");
    if (!["in_progress", "paused", "done"].includes(job.status)) {
      throw new Error(
        "Peminjaman part hanya untuk job in_progress / paused / done"
      );
    }
    const assignees = loadAssignees(wb, jobs);
    const techs = readRows(getSheet(wb, SHEETS.technicians)).map(mapTechnician);
    assertJobNotesWritePermission(job, input.actor, assignees, techs);
    const part_name = input.part_name.trim();
    if (!part_name) throw new Error("Nama part wajib diisi");

    const partLoans = loadPartLoans(wb);
    const audits = loadAuditLog(wb);
    const requestedId = String(input.id || "").trim();
    if (requestedId) {
      const existing = partLoans.find((p) => p.id === requestedId);
      if (existing) return existing;
    }
    const forJob = partLoans.filter((p) => p.job_id === input.job_id);
    const order =
      forJob.reduce((max, p) => Math.max(max, p.order), 0) + 1;
    const at = nowIso();
    const status: PartLoanStatus =
      input.status === "closed" ? "closed" : "open";
    const row: JobPartLoan = {
      id: requestedId || uuidv4(),
      job_id: input.job_id,
      order,
      part_name,
      status,
      note: (input.note || "").trim(),
      user_id: input.actor?.user_id || "",
      user_name: input.actor?.user_name || "",
      updated_at: at,
    };
    partLoans.push(row);
    audits.push(
      makeAuditEntry({
        action: "part_loan_create",
        entity: "job_part_loan",
        entity_id: row.id,
        detail: `${job.title} · #${order} ${part_name} · ${status}`,
        actor: input.actor,
        at,
      })
    );
    writeSheet(wb, SHEETS.partLoans, PART_LOAN_HEADERS, partLoans.map(partLoanToRow));
    writeSheet(wb, SHEETS.audit, AUDIT_HEADERS, audits.map(auditToRow));
    await appendJobChangeBackup({
      action: "create",
      entity: "job_part_loan",
      entity_id: row.id,
      job_id: input.job_id,
      summary: `Tambah part loan #${order} ${part_name}`,
      before: null,
      after: { part_loan: { ...row }, job: { ...job } },
      actor: input.actor,
      at,
    });
    await saveWorkbook(wb);
    return row;
  });
}

export async function updateJobPartLoan(
  loanId: string,
  input: {
    part_name?: string;
    note?: string;
    status?: PartLoanStatus;
    actor?: AuditActor | null;
  }
): Promise<JobPartLoan> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    const jobs = readRows(getSheet(wb, SHEETS.jobs)).map(mapJob);
    const partLoans = loadPartLoans(wb);
    const audits = loadAuditLog(wb);
    const row = partLoans.find((p) => p.id === loanId);
    if (!row) throw new Error("Peminjaman part tidak ditemukan");
    const job = jobs.find((j) => j.id === row.job_id);
    if (!job) throw new Error("Job not found");
    if (!["in_progress", "paused", "done"].includes(job.status)) {
      throw new Error(
        "Peminjaman part hanya bisa diubah pada job in_progress / paused / done"
      );
    }
    const assignees = loadAssignees(wb, jobs);
    const techs = readRows(getSheet(wb, SHEETS.technicians)).map(mapTechnician);
    assertJobNotesWritePermission(job, input.actor, assignees, techs);

    const beforeRow = { ...row };

    if (input.part_name !== undefined) {
      const part_name = input.part_name.trim();
      if (!part_name) throw new Error("Nama part wajib diisi");
      row.part_name = part_name;
    }
    if (input.note !== undefined) row.note = input.note.trim();
    if (input.status !== undefined) {
      row.status = input.status === "closed" ? "closed" : "open";
    }
    row.user_id = input.actor?.user_id || row.user_id;
    row.user_name = input.actor?.user_name || row.user_name;
    row.updated_at = nowIso();

    audits.push(
      makeAuditEntry({
        action: "part_loan_update",
        entity: "job_part_loan",
        entity_id: row.id,
        detail: `${job.title} · #${row.order} ${row.part_name} · ${row.status}`,
        actor: input.actor,
      })
    );
    writeSheet(wb, SHEETS.partLoans, PART_LOAN_HEADERS, partLoans.map(partLoanToRow));
    writeSheet(wb, SHEETS.audit, AUDIT_HEADERS, audits.map(auditToRow));
    await appendJobChangeBackup({
      action: "update",
      entity: "job_part_loan",
      entity_id: row.id,
      job_id: row.job_id,
      summary: `Update part loan #${row.order} ${row.part_name}`,
      before: { part_loan: beforeRow, job: { ...job } },
      after: { part_loan: { ...row }, job: { ...job } },
      actor: input.actor,
    });
    await saveWorkbook(wb);
    return row;
  });
}

export async function deleteJobPartLoan(
  loanId: string,
  actor?: AuditActor | null
): Promise<{ ok: true }> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    const jobs = readRows(getSheet(wb, SHEETS.jobs)).map(mapJob);
    let partLoans = loadPartLoans(wb);
    const audits = loadAuditLog(wb);
    const row = partLoans.find((p) => p.id === loanId);
    if (!row) return { ok: true };
    const job = jobs.find((j) => j.id === row.job_id);
    if (
      job &&
      !["in_progress", "paused", "done"].includes(job.status)
    ) {
      throw new Error(
        "Peminjaman part hanya bisa dihapus pada job in_progress / paused / done"
      );
    }
    if (job) {
      const assignees = loadAssignees(wb, jobs);
      assertJobNotesDeletePermission(
        job,
        actor,
        assigneesForJob(assignees, job.id).length
      );
    }

    partLoans = partLoans.filter((p) => p.id !== loanId);
    audits.push(
      makeAuditEntry({
        action: "part_loan_delete",
        entity: "job_part_loan",
        entity_id: loanId,
        detail: `${job?.title || row.job_id} · #${row.order} ${row.part_name}`,
        actor,
      })
    );
    writeSheet(wb, SHEETS.partLoans, PART_LOAN_HEADERS, partLoans.map(partLoanToRow));
    writeSheet(wb, SHEETS.audit, AUDIT_HEADERS, audits.map(auditToRow));
    await appendJobChangeBackup({
      action: "delete",
      entity: "job_part_loan",
      entity_id: loanId,
      job_id: row.job_id,
      summary: `Hapus part loan #${row.order} ${row.part_name}`,
      before: { part_loan: { ...row }, job: job ? { ...job } : null },
      after: null,
      actor,
    });
    await saveWorkbook(wb);
    return { ok: true };
  });
}

export async function createUnit(input: {
  id?: string;
  code: string;
  name: string;
  serial_number: string;
}): Promise<Unit> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    const jobs = readRows(getSheet(wb, SHEETS.jobs)).map(mapJob);
    const units = loadUnits(wb, jobs);
    const requestedId = String(input.id || "").trim();
    if (requestedId) {
      const existing = units.find((u) => u.id === requestedId);
      if (existing) return existing;
    }
    const code = input.code.trim().toUpperCase();
    const name = input.name.trim();
    const serial_number = input.serial_number.trim();
    if (!code || !name || !serial_number) {
      throw new Error("code, name, dan serial_number wajib diisi");
    }
    if (units.some((u) => u.code.toUpperCase() === code)) {
      throw new Error("Nomor unit sudah dipakai");
    }
    const unit: Unit = {
      id: requestedId || `U-${uuidv4().slice(0, 8)}`,
      code,
      name,
      serial_number,
      active: "1",
    };
    units.push(unit);
    writeSheet(wb, SHEETS.units, UNIT_HEADERS, units.map(unitToRow));
    await saveWorkbook(wb);
    return unit;
  });
}

export async function updateUnit(
  unitId: string,
  input: { code: string; name: string; serial_number: string; active?: string }
): Promise<Unit> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    const jobs = readRows(getSheet(wb, SHEETS.jobs)).map(mapJob);
    const units = loadUnits(wb, jobs);
    const unit = units.find((u) => u.id === unitId);
    if (!unit) throw new Error("Unit not found");
    const code = input.code.trim().toUpperCase();
    const name = input.name.trim();
    const serial_number = input.serial_number.trim();
    if (!code || !name || !serial_number) {
      throw new Error("code, name, dan serial_number wajib diisi");
    }
    if (units.some((u) => u.id !== unitId && u.code.toUpperCase() === code)) {
      throw new Error("Nomor unit sudah dipakai");
    }
    unit.code = code;
    unit.name = name;
    unit.serial_number = serial_number;
    if (input.active === "0" || input.active === "1") unit.active = input.active;

    // Refresh denormalized label on jobs that use this unit
    const label = unitLabel(unit);
    jobs.forEach((j) => {
      if (j.unit_id === unitId) j.unit = label;
    });

    writeSheet(wb, SHEETS.units, UNIT_HEADERS, units.map(unitToRow));
    writeSheet(wb, SHEETS.jobs, JOB_HEADERS, jobs.map(jobToRow));
    await saveWorkbook(wb);
    return unit;
  });
}

export async function deleteUnit(unitId: string): Promise<{ ok: true }> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    const jobs = readRows(getSheet(wb, SHEETS.jobs)).map(mapJob);
    let units = loadUnits(wb, jobs);
    const unit = units.find((u) => u.id === unitId);
    if (!unit) throw new Error("Unit not found");
    const usedBy = jobs.filter((j) => j.unit_id === unitId);
    if (usedBy.length > 0) {
      throw new Error(
        `Unit masih dipakai ${usedBy.length} job. Hapus/ubah job terkait dulu, atau nonaktifkan lewat Edit.`
      );
    }
    units = units.filter((u) => u.id !== unitId);
    writeSheet(wb, SHEETS.units, UNIT_HEADERS, units.map(unitToRow));
    await saveWorkbook(wb);
    return { ok: true };
  });
}

function normalizeUnitStatus(raw: string): "1" | "0" | null {
  const status = raw.trim().toLowerCase();
  if (!status) return null;
  if (["1", "aktif", "active", "ya", "yes"].includes(status)) return "1";
  if (["0", "nonaktif", "non-aktif", "inactive", "tidak", "no"].includes(status)) {
    return "0";
  }
  return null;
}

export type UnitImportPreviewRow = {
  row: number;
  code: string;
  name: string;
  serial_number: string;
  active: "" | "1" | "0";
  ok: boolean;
  action: "create" | "update" | "skip";
  error?: string;
};

export type UnitImportCommitRow = {
  code: string;
  name: string;
  serial_number: string;
  active?: "" | "1" | "0";
  action: "create" | "update";
};

function parseUnitImportSheet(ws: ExcelJS.Worksheet): {
  headerRow: number;
  cCode: number;
  cName: number;
  cSerial: number;
  cStatus: number;
} {
  const headerMap: Record<string, number> = {};
  let headerRow = 1;
  // Prefer first row; also allow header found later like other imports
  const found = findSheetHeader(
    ws,
    ["nomor unit", "no unit", "no. unit", "code", "kode", "unit"],
    ["model", "name", "nama", "nama unit"]
  );
  if (found) {
    headerRow = found.headerRow;
    Object.assign(headerMap, found.headerMap);
  } else {
    ws.getRow(1).eachCell((cell, column) => {
      const key = cellStr(cell.value).trim().toLowerCase();
      if (key) headerMap[key] = column;
    });
  }
  const col = (...names: string[]) => {
    for (const name of names) {
      const column = headerMap[name.toLowerCase()];
      if (column) return column;
    }
    return 0;
  };

  const cCode = col("nomor unit", "no unit", "no. unit", "code", "kode", "unit");
  const cName = col("model", "name", "nama", "nama unit");
  const cSerial = col(
    "serial number",
    "serial_number",
    "serialnumber",
    "nomor seri",
    "no seri",
    "no. seri",
    "sn"
  );
  const cStatus = col("status", "active", "aktif");
  if (!cCode || !cName || !cSerial) {
    throw new Error(
      'Kolom wajib tidak ditemukan. Butuh header "Nomor unit", "Model", dan "Serial number".'
    );
  }
  return { headerRow, cCode, cName, cSerial, cStatus };
}

/** Parse Excel and validate unit rows without writing to DB. */
export async function previewUnitsFromBuffer(
  buffer: ArrayBuffer | Buffer
): Promise<{
  rows: UnitImportPreviewRow[];
  okCount: number;
  errorCount: number;
}> {
  return withDbLock(async () => {
    const src = new ExcelJS.Workbook();
    const bytes =
      buffer instanceof ArrayBuffer
        ? Buffer.from(new Uint8Array(buffer))
        : Buffer.from(buffer);
    await src.xlsx.load(bytes as unknown as ExcelJS.Buffer);
    const ws = src.worksheets[0];
    if (!ws) throw new Error("File Excel kosong / tidak ada sheet");

    const { headerRow, cCode, cName, cSerial, cStatus } =
      parseUnitImportSheet(ws);
    const wb = await loadWorkbook();
    const jobs = readRows(getSheet(wb, SHEETS.jobs)).map(mapJob);
    const units = loadUnits(wb, jobs);
    const seenCode = new Set<string>();
    const rows: UnitImportPreviewRow[] = [];

    ws.eachRow((row, rowNumber) => {
      if (rowNumber <= headerRow) return;
      const code = cellStr(row.getCell(cCode).value).trim().toUpperCase();
      const name = cellStr(row.getCell(cName).value).trim();
      const serial_number = cellStr(row.getCell(cSerial).value).trim();
      const statusRaw = cStatus
        ? cellStr(row.getCell(cStatus).value).trim()
        : "";
      if (!code && !name && !serial_number && !statusRaw) return;

      const activeNorm = normalizeUnitStatus(statusRaw);
      const active: "" | "1" | "0" = activeNorm || "";
      const base: UnitImportPreviewRow = {
        row: rowNumber,
        code,
        name,
        serial_number,
        active,
        ok: false,
        action: "skip",
      };

      if (!code || !name || !serial_number) {
        rows.push({
          ...base,
          error: "nomor unit, model, dan serial number wajib diisi",
        });
        return;
      }
      if (statusRaw && !activeNorm) {
        rows.push({
          ...base,
          error: `status "${statusRaw}" tidak valid (gunakan aktif/nonaktif)`,
        });
        return;
      }
      if (seenCode.has(code)) {
        rows.push({
          ...base,
          error: `nomor unit duplikat di file (${code})`,
        });
        return;
      }

      seenCode.add(code);
      const existing = units.find((u) => u.code.toUpperCase() === code);
      rows.push({
        ...base,
        ok: true,
        action: existing ? "update" : "create",
      });
    });

    return {
      rows,
      okCount: rows.filter((r) => r.ok).length,
      errorCount: rows.filter((r) => !r.ok).length,
    };
  });
}

/** Commit selected unit preview rows to DB. */
export async function commitUnitsImport(
  rows: UnitImportCommitRow[]
): Promise<{ imported: number; updated: number; skipped: string[] }> {
  return withDbLock(async () => {
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new Error("Tidak ada baris yang dipilih");
    }
    const wb = await loadWorkbook();
    const jobs = readRows(getSheet(wb, SHEETS.jobs)).map(mapJob);
    const units = loadUnits(wb, jobs);
    const skipped: string[] = [];
    let imported = 0;
    let updated = 0;
    let changed = false;

    for (const row of rows) {
      const code = String(row.code || "").trim().toUpperCase();
      const name = String(row.name || "").trim();
      const serial_number = String(row.serial_number || "").trim();
      const activeRaw = String(row.active || "").trim();
      const active = normalizeUnitStatus(activeRaw);
      const action = row.action === "update" ? "update" : "create";
      if (!code || !name || !serial_number) {
        skipped.push(`${code || name || "?"}: field wajib kosong`);
        continue;
      }
      if (activeRaw && !active) {
        skipped.push(`${code}: status tidak valid`);
        continue;
      }

      const existing = units.find((u) => u.code.toUpperCase() === code);
      if (action === "update" || existing) {
        if (!existing) {
          skipped.push(`${code}: unit tidak ditemukan untuk update`);
          continue;
        }
        existing.name = name;
        existing.serial_number = serial_number;
        if (active) existing.active = active;
        const label = unitLabel(existing);
        jobs.forEach((job) => {
          if (job.unit_id === existing.id) job.unit = label;
        });
        updated += 1;
        changed = true;
        continue;
      }

      units.push({
        id: `U-${uuidv4().slice(0, 8)}`,
        code,
        name,
        serial_number,
        active: active || "1",
      });
      imported += 1;
      changed = true;
    }

    if (changed) {
      writeSheet(wb, SHEETS.units, UNIT_HEADERS, units.map(unitToRow));
      writeSheet(wb, SHEETS.jobs, JOB_HEADERS, jobs.map(jobToRow));
      await saveWorkbook(wb);
    }
    return {
      imported,
      updated,
      skipped: skipped.slice(0, 50),
    };
  });
}

export async function importUnitsFromBuffer(
  buffer: ArrayBuffer | Buffer
): Promise<{
  imported: number;
  updated: number;
  skipped: string[];
}> {
  const preview = await previewUnitsFromBuffer(buffer);
  const rows: UnitImportCommitRow[] = preview.rows
    .filter((r) => r.ok)
    .map((r) => ({
      code: r.code,
      name: r.name,
      serial_number: r.serial_number,
      active: r.active,
      action: r.action === "update" ? ("update" as const) : ("create" as const),
    }));
  if (!rows.length) {
    throw new Error(
      preview.errorCount
        ? `Tidak ada baris valid (${preview.errorCount} error)`
        : "Tidak ada baris data unit yang bisa diimpor"
    );
  }
  return commitUnitsImport(rows);
}

export async function setTechnicianStatus(
  techId: string,
  status: TechnicianStatus
): Promise<Technician> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    const techs = readRows(getSheet(wb, SHEETS.technicians)).map(mapTechnician);
    const tech = techs.find((t) => t.id === techId);
    if (!tech) throw new Error("Technician not found");
    if (tech.status === "busy" && status !== "busy") {
      throw new Error("Teknisi sedang mengerjakan job. Selesaikan job dulu.");
    }
    tech.status = status;
    if (status !== "busy") tech.current_job_id = "";
    writeSheet(wb, SHEETS.technicians, TECH_HEADERS, techs.map(techToRow));
    await saveWorkbook(wb);
    return tech;
  });
}

export async function createTechnician(input: {
  id?: string;
  name: string;
  sn: string;
  badge_id: string;
  email: string;
  phone?: string;
  status?: Exclude<TechnicianStatus, "busy">;
  superior_user_id?: string;
  /** Link an existing Master User (level teknisi) instead of creating a login. */
  user_id?: string;
}): Promise<Technician> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    const techs = readRows(getSheet(wb, SHEETS.technicians)).map(mapTechnician);
    const users = readUsers(wb);
    const requestedId = String(input.id || "").trim();
    if (requestedId) {
      const existing = techs.find((t) => t.id === requestedId);
      if (existing) return existing;
    }
    const fields = validateTechnicianFields(
      {
        name: input.name,
        sn: input.sn,
        badge_id: input.badge_id,
        email: input.email,
        phone: input.phone || "",
      },
      techs
    );
    const status: TechnicianStatus =
      input.status === "offline" ? "offline" : "available";
    const superior = resolveForemanSuperior(wb, input.superior_user_id);
    const tech: Technician = {
      id: requestedId || `T-${uuidv4().slice(0, 8)}`,
      name: fields.name,
      sn: fields.sn,
      badge_id: fields.badge_id,
      email: fields.email,
      status,
      current_job_id: "",
      phone: fields.phone,
      superior_user_id: superior.superior_user_id,
      superior_user_name: superior.superior_user_name,
      user_id: "",
    };

    const linkUserId = String(input.user_id || "").trim();
    if (linkUserId) {
      const user = users.find((u) => u.id === linkUserId);
      if (!user) throw new Error("User tidak ditemukan");
      if (user.level !== "teknisi") {
        throw new Error("User harus level teknisi");
      }
      if (user.active !== "1") throw new Error("User nonaktif");
      const other = techs.find((t) => t.user_id === user.id);
      if (other) {
        throw new Error(
          `User "${user.username}" sudah tertaut ke teknisi ${other.name}`
        );
      }
      tech.user_id = user.id;
      user.name = tech.name;
      user.email = tech.email || user.email;
      user.phone = tech.phone || user.phone;
      user.active = "1";
    } else {
      await ensureTechnicianLoginUser(techs, users, tech, { throwOnSkip: true });
    }

    techs.push(tech);
    writeSheet(wb, SHEETS.technicians, TECH_HEADERS, techs.map(techToRow));
    writeSheet(wb, SHEETS.users, USER_HEADERS, users.map(userToRow));
    await saveWorkbook(wb);
    return tech;
  });
}

function normalizeTechStatus(
  raw: string
): Exclude<TechnicianStatus, "busy"> | null {
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (["offline", "off", "tidak hadir"].includes(s)) return "offline";
  if (["available", "avail", "hadir", "aktif", "active"].includes(s)) {
    return "available";
  }
  return null;
}

export type TechnicianImportPreviewRow = {
  row: number;
  name: string;
  sn: string;
  badge_id: string;
  email: string;
  phone: string;
  status: "" | "available" | "offline";
  /** Shift label from Excel (name or code). */
  shift_name: string;
  /** Resolved Master Shift id when shift_name is valid. */
  shift_id: string;
  ok: boolean;
  action: "create" | "update" | "skip";
  error?: string;
};

export type TechnicianImportCommitRow = {
  name: string;
  sn: string;
  badge_id: string;
  email: string;
  phone: string;
  status?: "" | "available" | "offline";
  shift_id?: string;
  shift_name?: string;
  action: "create" | "update";
};

function parseTechnicianImportSheet(ws: ExcelJS.Worksheet): {
  headerRow: number;
  cName: number;
  cSn: number;
  cBadge: number;
  cEmail: number;
  cPhone: number;
  cStatus: number;
  cShift: number;
} {
  const found = findSheetHeader(ws, TECH_SN_HEADERS, TECH_NAME_HEADERS);
  if (!found) {
    throw new Error(
      'Kolom wajib tidak ditemukan. Butuh "Nama Karyawan" / "Nama" dan "SN" / "Pernr".'
    );
  }
  const { headerRow, headerMap } = found;
  const col = (...names: string[]) => {
    for (const n of names) {
      const c = headerMap[n.toLowerCase()];
      if (c) return c;
    }
    return 0;
  };
  const cName = col(...TECH_NAME_HEADERS);
  const cSn = col(...TECH_SN_HEADERS);
  const cBadge = col(...TECH_BADGE_HEADERS);
  const cEmail = col(...TECH_EMAIL_HEADERS);
  const cPhone = col("phone", "telepon", "telp", "hp", "no hp", "no. hp");
  const cStatus = col("status");
  const cShift = col("shift", "shift name", "nama shift", "kode shift");
  if (!cName || !cSn || !cBadge || !cEmail) {
    throw new Error(
      'Kolom wajib tidak ditemukan. Butuh Nama, SN/Pernr, Badge ID (No. ID Badge), dan Email.'
    );
  }
  return { headerRow, cName, cSn, cBadge, cEmail, cPhone, cStatus, cShift };
}

function resolveShiftFromCatalog(
  raw: string,
  shifts: Shift[]
): { id: string; name: string } | null | "invalid" {
  const label = String(raw || "").trim();
  if (!label) return null;
  const key = label.toLowerCase();
  const match = shifts.find((s) => {
    const name = String(s.name || "").trim().toLowerCase();
    const code = String(s.code || "").trim().toLowerCase();
    return name === key || code === key || shiftLabel(s).toLowerCase() === key;
  });
  if (!match) return "invalid";
  return { id: match.id, name: shiftLabel(match) || match.name };
}

function applyTechnicianShiftToUsers(
  techs: Technician[],
  users: AppUser[],
  shiftBySn: Map<string, string>
) {
  for (const tech of techs) {
    const shiftId = shiftBySn.get(tech.sn.trim().toLowerCase());
    if (shiftId == null) continue;
    if (!tech.user_id) continue;
    const user = users.find((u) => u.id === tech.user_id);
    if (!user) continue;
    user.shift_id = shiftId;
  }
}

/** Parse Excel and validate rows without writing to DB. */
export async function previewTechniciansFromBuffer(
  buffer: ArrayBuffer | Buffer
): Promise<{
  rows: TechnicianImportPreviewRow[];
  okCount: number;
  errorCount: number;
}> {
  return withDbLock(async () => {
    const src = new ExcelJS.Workbook();
    const bytes =
      buffer instanceof ArrayBuffer
        ? Buffer.from(new Uint8Array(buffer))
        : Buffer.from(buffer);
    await src.xlsx.load(bytes as unknown as ExcelJS.Buffer);
    const ws = src.worksheets[0];
    if (!ws) throw new Error("File Excel kosong / tidak ada sheet");

    const { headerRow, cName, cSn, cBadge, cEmail, cPhone, cStatus, cShift } =
      parseTechnicianImportSheet(ws);
    const wb = await loadWorkbook();
    const techs = readRows(getSheet(wb, SHEETS.technicians)).map(mapTechnician);
    const shifts = await listShifts({ includeInactive: true });
    const seenSn = new Set<string>();
    const seenBadge = new Set<string>();
    const seenEmail = new Set<string>();
    const rows: TechnicianImportPreviewRow[] = [];

    ws.eachRow((row, rowNumber) => {
      if (rowNumber <= headerRow) return;
      const name = cellStr(row.getCell(cName).value).trim();
      const sn = cellStr(row.getCell(cSn).value).trim();
      const badge_id = cellStr(row.getCell(cBadge).value).trim();
      const emailRaw = cellStr(row.getCell(cEmail).value).trim();
      const phone = cPhone ? cellStr(row.getCell(cPhone).value).trim() : "";
      const statusRaw = cStatus
        ? cellStr(row.getCell(cStatus).value).trim()
        : "";
      const shiftRaw = cShift
        ? cellStr(row.getCell(cShift).value).trim()
        : "";
      if (!name && !sn && !badge_id && !emailRaw) return;

      const statusNorm = normalizeTechStatus(statusRaw);
      const status: "" | "available" | "offline" = statusNorm || "";
      const shiftResolved = resolveShiftFromCatalog(shiftRaw, shifts);
      const base: TechnicianImportPreviewRow = {
        row: rowNumber,
        name,
        sn,
        badge_id,
        email: emailRaw,
        phone,
        status,
        shift_name: shiftRaw,
        shift_id:
          shiftResolved && shiftResolved !== "invalid" ? shiftResolved.id : "",
        ok: false,
        action: "skip",
      };
      if (shiftResolved === "invalid") {
        rows.push({
          ...base,
          error: `Shift tidak ditemukan di Master Shift (${shiftRaw})`,
        });
        return;
      }
      if (shiftResolved) {
        base.shift_name = shiftResolved.name;
        base.shift_id = shiftResolved.id;
      }

      if (!name || !sn || !badge_id || !emailRaw) {
        rows.push({
          ...base,
          error:
            "nama, SN/Pernr, Badge ID, dan email wajib diisi",
        });
        return;
      }
      if (!isValidTechEmail(emailRaw)) {
        rows.push({
          ...base,
          error: `format email tidak valid (${emailRaw})`,
        });
        return;
      }
      const email = normalizeTechEmail(emailRaw);
      const snKey = sn.toLowerCase();
      const badgeKey = badge_id.toLowerCase();
      if (seenSn.has(snKey)) {
        rows.push({ ...base, email, error: `SN/Pernr duplikat di file (${sn})` });
        return;
      }
      if (seenBadge.has(badgeKey)) {
        rows.push({
          ...base,
          email,
          error: `Badge ID duplikat di file (${badge_id})`,
        });
        return;
      }
      if (seenEmail.has(email)) {
        rows.push({
          ...base,
          email,
          error: `Email duplikat di file (${email})`,
        });
        return;
      }

      const existing = techs.find(
        (t) => t.sn.trim().toLowerCase() === snKey
      );
      try {
        validateTechnicianFields(
          {
            name,
            sn,
            badge_id,
            email,
            phone: phone || (existing ? existing.phone : ""),
          },
          techs,
          existing?.id
        );
      } catch (e) {
        rows.push({
          ...base,
          email,
          error: e instanceof Error ? e.message : "validasi gagal",
        });
        return;
      }

      if (existing) {
        seenSn.add(snKey);
        seenBadge.add(badgeKey);
        seenEmail.add(email);
        rows.push({
          ...base,
          email,
          phone: phone || existing.phone,
          ok: true,
          action: "update",
        });
        return;
      }

      if (!phone) {
        rows.push({
          ...base,
          email,
          error: "telepon wajib untuk data baru",
        });
        return;
      }

      seenSn.add(snKey);
      seenBadge.add(badgeKey);
      seenEmail.add(email);
      rows.push({
        ...base,
        email,
        ok: true,
        action: "create",
      });
    });

    return {
      rows,
      okCount: rows.filter((r) => r.ok).length,
      errorCount: rows.filter((r) => !r.ok).length,
    };
  });
}

/** Commit selected preview rows to DB. */
export async function commitTechniciansImport(
  rows: TechnicianImportCommitRow[]
): Promise<{ imported: number; updated: number; skipped: string[] }> {
  return withDbLock(async () => {
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new Error("Tidak ada baris yang dipilih");
    }
    const wb = await loadWorkbook();
    const techs = readRows(getSheet(wb, SHEETS.technicians)).map(mapTechnician);
    const shifts = await listShifts({ includeInactive: true });
    const skipped: string[] = [];
    let imported = 0;
    let updated = 0;
    const shiftBySn = new Map<string, string>();

    for (const row of rows) {
      const name = String(row.name || "").trim();
      const sn = String(row.sn || "").trim();
      const badge_id = String(row.badge_id || "").trim();
      const emailRaw = String(row.email || "").trim();
      const phone = String(row.phone || "").trim();
      const status = normalizeTechStatus(String(row.status || ""));
      const action = row.action === "update" ? "update" : "create";
      const shiftRaw = String(row.shift_name || "").trim();
      const shiftFromId = String(row.shift_id || "").trim();
      let shiftId = "";
      if (shiftFromId) {
        const known = shifts.find((s) => s.id === shiftFromId);
        if (!known) {
          skipped.push(`${sn || name || "?"}: shift_id tidak valid`);
          continue;
        }
        shiftId = known.id;
      } else if (shiftRaw) {
        const resolved = resolveShiftFromCatalog(shiftRaw, shifts);
        if (resolved === "invalid" || !resolved) {
          skipped.push(
            `${sn || name || "?"}: Shift tidak ditemukan (${shiftRaw})`
          );
          continue;
        }
        shiftId = resolved.id;
      }
      if (!name || !sn || !badge_id || !emailRaw) {
        skipped.push(`${sn || name || "?"}: field wajib kosong`);
        continue;
      }
      if (!isValidTechEmail(emailRaw)) {
        skipped.push(`${sn}: email tidak valid`);
        continue;
      }
      const email = normalizeTechEmail(emailRaw);
      const existing = techs.find(
        (t) => t.sn.trim().toLowerCase() === sn.toLowerCase()
      );

      if (action === "update" || existing) {
        if (!existing) {
          skipped.push(`${sn}: teknisi tidak ditemukan untuk update`);
          continue;
        }
        try {
          const fields = validateTechnicianFields(
            { name, sn, badge_id, email, phone: phone || existing.phone },
            techs,
            existing.id
          );
          existing.name = fields.name;
          existing.sn = fields.sn;
          existing.badge_id = fields.badge_id;
          existing.email = fields.email;
          existing.phone = fields.phone;
          if (status && existing.status !== "busy") {
            existing.status = status;
            existing.current_job_id = "";
          }
          if (shiftId) shiftBySn.set(existing.sn.trim().toLowerCase(), shiftId);
          updated += 1;
        } catch (e) {
          skipped.push(
            `${sn}: ${e instanceof Error ? e.message : "validasi gagal"}`
          );
        }
        continue;
      }

      if (!phone) {
        skipped.push(`${sn}: telepon wajib untuk data baru`);
        continue;
      }
      try {
        const fields = validateTechnicianFields(
          { name, sn, badge_id, email, phone },
          techs
        );
        techs.push({
          id: `T-${uuidv4().slice(0, 8)}`,
          name: fields.name,
          sn: fields.sn,
          badge_id: fields.badge_id,
          email: fields.email,
          phone: fields.phone,
          status: status || "available",
          current_job_id: "",
          superior_user_id: "",
          superior_user_name: "",
        });
        if (shiftId) shiftBySn.set(fields.sn.trim().toLowerCase(), shiftId);
        imported += 1;
      } catch (e) {
        skipped.push(
          `${sn}: ${e instanceof Error ? e.message : "validasi gagal"}`
        );
      }
    }

    if (imported === 0 && updated === 0) {
      throw new Error(
        skipped.length
          ? `Tidak ada baris yang berhasil disimpan. ${skipped[0]}`
          : "Tidak ada baris yang berhasil disimpan"
      );
    }
    const users = readUsers(wb);
    for (const t of techs) {
      await ensureTechnicianLoginUser(techs, users, t, { reactivate: true });
    }
    applyTechnicianShiftToUsers(techs, users, shiftBySn);
    writeSheet(wb, SHEETS.technicians, TECH_HEADERS, techs.map(techToRow));
    writeSheet(wb, SHEETS.users, USER_HEADERS, users.map(userToRow));
    await saveWorkbook(wb);
    return { imported, updated, skipped: skipped.slice(0, 50) };
  });
}

export async function importTechniciansFromBuffer(
  buffer: ArrayBuffer | Buffer,
  opts?: {
    /** Create missing technicians when phone column absent (uses placeholder). */
    createMissingWithoutPhone?: boolean;
    /** If false, only update existing SN matches (default true for file upload). */
    createMissing?: boolean;
  }
): Promise<{
  imported: number;
  updated: number;
  skipped: string[];
  unmatched: string[];
}> {
  const createMissing = opts?.createMissing !== false;
  const createMissingWithoutPhone = opts?.createMissingWithoutPhone === true;

  return withDbLock(async () => {
    const src = new ExcelJS.Workbook();
    const bytes =
      buffer instanceof ArrayBuffer
        ? Buffer.from(new Uint8Array(buffer))
        : Buffer.from(buffer);
    await src.xlsx.load(bytes as unknown as ExcelJS.Buffer);
    const ws = src.worksheets[0];
    if (!ws) throw new Error("File Excel kosong / tidak ada sheet");

    const { headerRow, cName, cSn, cBadge, cEmail, cPhone, cStatus, cShift } =
      parseTechnicianImportSheet(ws);

    const wb = await loadWorkbook();
    const techs = readRows(getSheet(wb, SHEETS.technicians)).map(mapTechnician);
    const shifts = await listShifts({ includeInactive: true });
    const skipped: string[] = [];
    const unmatched: string[] = [];
    let imported = 0;
    let updated = 0;
    let changed = false;
    const shiftBySn = new Map<string, string>();

    ws.eachRow((row, rowNumber) => {
      if (rowNumber <= headerRow) return;
      const name = cellStr(row.getCell(cName).value).trim();
      const sn = cellStr(row.getCell(cSn).value).trim();
      const badge_id = cellStr(row.getCell(cBadge).value).trim();
      const emailRaw = cellStr(row.getCell(cEmail).value).trim();
      const phone = cPhone ? cellStr(row.getCell(cPhone).value).trim() : "";
      const statusRaw = cStatus
        ? cellStr(row.getCell(cStatus).value).trim()
        : "";
      const shiftRaw = cShift
        ? cellStr(row.getCell(cShift).value).trim()
        : "";
      if (!name && !sn) return;
      if (!name || !sn || !badge_id || !emailRaw) {
        skipped.push(
          `Baris ${rowNumber}: nama, SN/Pernr, Badge ID, dan email wajib (${name || "?"} / ${sn || "?"} / ${badge_id || "?"} / ${emailRaw || "?"})`
        );
        return;
      }
      if (!isValidTechEmail(emailRaw)) {
        skipped.push(`Baris ${rowNumber}: format email tidak valid (${emailRaw})`);
        return;
      }
      const email = normalizeTechEmail(emailRaw);

      const status = normalizeTechStatus(statusRaw);
      const shiftResolved = resolveShiftFromCatalog(shiftRaw, shifts);
      if (shiftResolved === "invalid") {
        skipped.push(
          `Baris ${rowNumber}: Shift tidak ditemukan di Master Shift (${shiftRaw})`
        );
        return;
      }
      const existing = techs.find(
        (t) => t.sn.trim().toLowerCase() === sn.toLowerCase()
      );

      if (existing) {
        try {
          const fields = validateTechnicianFields(
            { name, sn, badge_id, email, phone: phone || existing.phone },
            techs,
            existing.id
          );
          existing.name = fields.name;
          existing.sn = fields.sn;
          existing.badge_id = fields.badge_id;
          existing.email = fields.email;
          existing.phone = fields.phone;
        } catch (e) {
          skipped.push(
            `Baris ${rowNumber}: ${e instanceof Error ? e.message : "validasi gagal"}`
          );
          return;
        }
        if (status && existing.status !== "busy") {
          existing.status = status;
          existing.current_job_id = "";
        }
        if (shiftResolved) {
          shiftBySn.set(existing.sn.trim().toLowerCase(), shiftResolved.id);
        }
        updated += 1;
        changed = true;
        return;
      }

      if (!createMissing) {
        unmatched.push(`${sn} — ${name}`);
        return;
      }

      if (!phone && !createMissingWithoutPhone) {
        skipped.push(`Baris ${rowNumber}: ${name} — telepon wajib untuk data baru`);
        return;
      }

      try {
        validateTechnicianFields(
          { name, sn, badge_id, email, phone: phone || "-" },
          techs
        );
      } catch (e) {
        skipped.push(
          `Baris ${rowNumber}: ${e instanceof Error ? e.message : "validasi gagal"}`
        );
        return;
      }

      techs.push({
        id: `T-${uuidv4().slice(0, 8)}`,
        name,
        sn,
        badge_id,
        email,
        phone: phone || "-",
        status: status || "available",
        current_job_id: "",
        superior_user_id: "",
        superior_user_name: "",
      });
      if (shiftResolved) {
        shiftBySn.set(sn.trim().toLowerCase(), shiftResolved.id);
      }
      imported += 1;
      changed = true;
    });

    if (!changed && skipped.length === 0 && unmatched.length === 0) {
      throw new Error("Tidak ada baris data teknisi yang bisa diimpor");
    }
    if (changed) {
      const users = readUsers(wb);
      for (const t of techs) {
        await ensureTechnicianLoginUser(techs, users, t, { reactivate: true });
      }
      applyTechnicianShiftToUsers(techs, users, shiftBySn);
      writeSheet(wb, SHEETS.technicians, TECH_HEADERS, techs.map(techToRow));
      writeSheet(wb, SHEETS.users, USER_HEADERS, users.map(userToRow));
      await saveWorkbook(wb);
    }
    return {
      imported,
      updated,
      skipped: skipped.slice(0, 50),
      unmatched: [...new Set(unmatched)].slice(0, 50),
    };
  });
}

export async function updateTechnician(
  techId: string,
  input: {
    name: string;
    sn: string;
    badge_id: string;
    email: string;
    phone?: string;
    status?: Exclude<TechnicianStatus, "busy">;
    superior_user_id?: string;
  }
): Promise<Technician> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    const techs = readRows(getSheet(wb, SHEETS.technicians)).map(mapTechnician);
    const tech = techs.find((t) => t.id === techId);
    if (!tech) throw new Error("Technician not found");
    const previousSn = tech.sn;
    const fields = validateTechnicianFields(
      {
        name: input.name,
        sn: input.sn,
        badge_id: input.badge_id,
        email: input.email,
        phone: input.phone ?? tech.phone,
      },
      techs,
      techId
    );
    tech.name = fields.name;
    tech.sn = fields.sn;
    tech.badge_id = fields.badge_id;
    tech.email = fields.email;
    tech.phone = fields.phone;
    const superior = resolveForemanSuperior(wb, input.superior_user_id, tech);
    tech.superior_user_id = superior.superior_user_id;
    tech.superior_user_name = superior.superior_user_name;
    if (input.status === "available" || input.status === "offline") {
      if (tech.status === "busy") {
        throw new Error("Teknisi sedang mengerjakan job. Selesaikan job dulu.");
      }
      tech.status = input.status;
      tech.current_job_id = "";
    }
    const users = readUsers(wb);
    await ensureTechnicianLoginUser(techs, users, tech, {
      previousSn,
      throwOnSkip: true,
    });
    writeSheet(wb, SHEETS.technicians, TECH_HEADERS, techs.map(techToRow));
    writeSheet(wb, SHEETS.users, USER_HEADERS, users.map(userToRow));
    await saveWorkbook(wb);
    return tech;
  });
}

export async function deleteTechnician(techId: string): Promise<{ ok: true }> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    let techs = readRows(getSheet(wb, SHEETS.technicians)).map(mapTechnician);
    const jobs = readRows(getSheet(wb, SHEETS.jobs)).map(mapJob);
    let assignees = loadAssignees(wb, jobs);
    const tech = techs.find((t) => t.id === techId);
    if (!tech) throw new Error("Technician not found");
    if (tech.status === "busy" || tech.current_job_id) {
      throw new Error(
        "Teknisi sedang mengerjakan job. Selesaikan/lepas job dulu sebelum hapus."
      );
    }
    const activeJobIds = new Set(
      jobs
        .filter((j) => !["done", "cancelled"].includes(j.status))
        .map((j) => j.id)
    );
    const activeLinks = assignees.filter(
      (a) => a.technician_id === techId && activeJobIds.has(a.job_id)
    );
    if (activeLinks.length > 0) {
      throw new Error(
        `Teknisi masih terpasang di ${activeLinks.length} job aktif. Lepas assign dulu.`
      );
    }
    techs = techs.filter((t) => t.id !== techId);
    assignees = assignees.filter((a) => a.technician_id !== techId);
    jobs.forEach((j) => {
      if (j.technician_id === techId) j.technician_id = "";
    });
    const users = readUsers(wb);
    if (tech.user_id) {
      const linked = users.find((u) => u.id === tech.user_id);
      if (linked) linked.active = "0";
    }
    writeSheet(wb, SHEETS.technicians, TECH_HEADERS, techs.map(techToRow));
    writeSheet(wb, SHEETS.users, USER_HEADERS, users.map(userToRow));
    writeSheet(wb, SHEETS.jobs, JOB_HEADERS, jobs.map(jobToRow));
    writeSheet(wb, SHEETS.assignees, ASSIGNEE_HEADERS, assignees.map(assigneeToRow));
    await saveWorkbook(wb);
    return { ok: true };
  });
}

type JobAction =
  | "assign"
  | "delegate"
  | "undelegate"
  | "start"
  | "pause"
  | "resume"
  | "start_step"
  | "start_steps"
  | "complete_step"
  | "set_step_technicians"
  | "set_step_note"
  | "edit_step_note"
  | "set_step_photo"
  | "complete"
  | "cancel"
  | "reopen";

type StepPhotoPayload = {
  photo_base64?: string;
  thumb_base64?: string;
  photo_mime?: string;
  photo_name?: string;
};

async function applyIncomingStepPhoto(
  step: JobStep,
  payload?: {
    photo_base64?: string;
    thumb_base64?: string;
    photo_mime?: string;
    photo_name?: string;
    photos?: StepPhotoPayload[];
    remove_photo_ids?: string[];
  }
): Promise<boolean> {
  const incoming: StepPhotoPayload[] = [];
  if (Array.isArray(payload?.photos) && payload.photos.length) {
    incoming.push(...payload.photos);
  } else if (String(payload?.photo_base64 || "").trim()) {
    incoming.push({
      photo_base64: payload?.photo_base64,
      thumb_base64: payload?.thumb_base64,
      photo_mime: payload?.photo_mime,
      photo_name: payload?.photo_name,
    });
  }
  const removeIds = (payload?.remove_photo_ids || [])
    .map((id) => String(id || "").trim())
    .filter(Boolean);
  let current = parseStepPhotos(step.photos, step.photo_name);
  for (const id of removeIds) {
    const hit = current.find((p) => p.id === id);
    if (hit) await deleteOneStepPhoto(hit);
    current = current.filter((p) => p.id !== id);
  }
  for (const item of incoming) {
    const raw = String(item.photo_base64 || "").trim();
    if (!raw) continue;
    if (current.length >= MAX_STEP_PHOTOS) {
      throw new Error(`Maksimal ${MAX_STEP_PHOTOS} foto per step`);
    }
    current.push(
      await saveStepPhotoFromBase64(
        step.id,
        raw,
        item.photo_mime,
        item.photo_name,
        item.thumb_base64
      )
    );
  }
  const attached = attachStepPhotoUrl({
    ...step,
    photos: current,
    photo_name: current[0]?.name || "",
  });
  step.photos = attached.photos;
  step.photo_name = attached.photo_name;
  step.photo_url = attached.photo_url;
  return incoming.length > 0 || removeIds.length > 0;
}

export async function jobAction(
  jobId: string,
  action: JobAction,
  payload?: {
    technician_id?: string;
    technician_ids?: string[];
    delegate_user_id?: string;
    step_id?: string;
    step_ids?: string[];
    /** sequential: auto-start first / next step. parallel: manual checkbox batch. */
    step_mode?: "sequential" | "parallel";
    auto_start_first?: boolean;
    auto_next?: boolean;
    note?: string;
    note_id?: string;
    file_base64?: string;
    file_mime?: string;
    file_name?: string;
    remove_file?: boolean;
    photo_base64?: string;
    thumb_base64?: string;
    photo_mime?: string;
    photo_name?: string;
    photos?: Array<{
      photo_base64?: string;
      thumb_base64?: string;
      photo_mime?: string;
      photo_name?: string;
    }>;
    remove_photo_ids?: string[];
    actor?: AuditActor | null;
    /** Frozen client clock (offline complete/pause) so sync does not recount from Date.now(). */
    duration_sec?: number;
    completed_at?: string;
    started_at?: string;
    /** When sequential auto-next starts the following step (client clock). */
    next_started_at?: string;
    paused_at?: string;
    total_paused_sec?: number;
    resumed_at?: string;
    step_snapshots?: Array<{
      id: string;
      duration_sec: number;
      started_at?: string;
    }>;
  }
): Promise<JobWithDetails> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    const techs = readRows(getSheet(wb, SHEETS.technicians)).map(mapTechnician);
    let jobs = readRows(getSheet(wb, SHEETS.jobs)).map(mapJob);
    let steps = readRows(getSheet(wb, SHEETS.steps)).map(mapStep);
    let events = readRows(getSheet(wb, SHEETS.events)).map(mapEvent);
    const audits = loadAuditLog(wb);
    let handovers = loadHandovers(wb);
    let partLoans = loadPartLoans(wb);
    let assignees = loadAssignees(wb, jobs);
    const actor = payload?.actor || null;

    const pushAudit = (auditAction: string, detail: string, entityId = jobId) => {
      audits.push(
        makeAuditEntry({
          action: auditAction,
          entity: "job",
          entity_id: entityId,
          detail,
          actor,
        })
      );
    };

    /** Restore completed/cancelled job from archive (or legacy live done/cancelled). */
    if (action === "reopen") {
      const live = jobs.find((j) => j.id === jobId);

      const activateLastStep = (jobStepsList: typeof steps) => {
        const ordered = jobStepsList
          .filter((s) => s.job_id === jobId)
          .sort((a, b) => a.order - b.order);
        const hasActive = ordered.some((s) => s.status === "in_progress");
        if (!hasActive && ordered.length > 0) {
          const last = ordered[ordered.length - 1];
          if (last.status === "done") {
            last.status = "in_progress";
            last.started_at = "";
            last.completed_at = "";
          }
        }
      };

      const rebindTechs = (rows: typeof assignees) => {
        for (const a of rows.filter((x) => x.job_id === jobId)) {
          const tech = techs.find((t) => t.id === a.technician_id);
          if (!tech) continue;
          if (tech.status === "available" || !tech.current_job_id) {
            tech.status = "busy";
            tech.current_job_id = jobId;
          }
        }
      };

      if (live && (live.status === "done" || live.status === "cancelled")) {
        if (live.started_at || live.status === "done") {
          live.status = "paused";
          live.completed_at = "";
          live.paused_at = nowIso();
          activateLastStep(steps);
          rebindTechs(assignees);
        } else if (assigneesForJob(assignees, jobId).length > 0) {
          live.status = "assigned";
          live.completed_at = "";
          live.paused_at = "";
          rebindTechs(assignees);
        } else {
          live.status = "queued";
          live.completed_at = "";
          live.paused_at = "";
        }
        const who = formatActorLabel(actor);
        const note =
          payload?.note || `Job dibuka kembali (status ${live.status})`;
        events.push(
          makeJobEvent(
            jobId,
            "reopened",
            who ? `${note} · oleh ${who}` : note,
            actor
          )
        );
        pushAudit(
          "reopen",
          `${live.title} · ${live.unit} · status ${live.status}`
        );
        writeSheet(wb, SHEETS.technicians, TECH_HEADERS, techs.map(techToRow));
        writeSheet(wb, SHEETS.jobs, JOB_HEADERS, jobs.map(jobToRow));
        writeSheet(wb, SHEETS.assignees, ASSIGNEE_HEADERS, assignees.map(assigneeToRow));
        writeSheet(wb, SHEETS.steps, STEP_HEADERS, steps.map(stepToRow));
        writeSheet(wb, SHEETS.events, EVENT_HEADERS, events.map(eventToRow));
        writeSheet(wb, SHEETS.audit, AUDIT_HEADERS, audits.map(auditToRow));
        await saveWorkbook(wb);
        return enrichJob(live, techs, steps, events, assignees, handovers, partLoans);
      }

      if (live) {
        throw new Error(
          "Hanya job completed/cancelled yang bisa dibuka kembali"
        );
      }

      let source: "completed" | "cancelled" = "completed";
      let snap = await takeCompletedJobFromArchive(jobId);
      if (!snap) {
        snap = await takeCancelledJobFromArchive(jobId);
        source = "cancelled";
      }
      if (!snap) {
        throw new Error(
          "Job tidak ditemukan di arsip completed / cancelled"
        );
      }

      const originalId = originalJobIdFromArchive(snap.job.id);
      const restoreId = jobs.some((j) => j.id === originalId)
        ? snap.job.id
        : originalId;
      const rebound = rebindJobBundleIds(snap, restoreId);

      const restored: Job = { ...rebound.job };
      const restoredSteps = rebound.steps.map((s) => ({ ...s }));
      const usePaused =
        source === "completed" || Boolean(restored.started_at);

      if (usePaused) {
        restored.status = "paused";
        restored.completed_at = "";
        restored.paused_at = nowIso();
        const ordered = restoredSteps.sort((a, b) => a.order - b.order);
        const hasActive = ordered.some((s) => s.status === "in_progress");
        if (!hasActive && ordered.length > 0) {
          const last = ordered[ordered.length - 1];
          if (last.status === "done") {
            last.status = "in_progress";
            last.started_at = "";
            last.completed_at = "";
          }
        }
      } else if (rebound.assignees.length > 0) {
        restored.status = "assigned";
        restored.completed_at = "";
        restored.paused_at = "";
      } else {
        restored.status = "queued";
        restored.completed_at = "";
        restored.paused_at = "";
      }

      jobs.push(restored);
      steps.push(...restoredSteps);
      events.push(...rebound.events);
      assignees.push(...rebound.assignees);
      handovers.push(...rebound.handovers);
      partLoans.push(...rebound.part_loans);

      if (restored.status === "paused" || restored.status === "assigned") {
        for (const a of rebound.assignees) {
          const tech = techs.find((t) => t.id === a.technician_id);
          if (!tech) continue;
          if (tech.status === "available" || !tech.current_job_id) {
            tech.status = "busy";
            tech.current_job_id = restoreId;
          }
        }
      }

      const who = formatActorLabel(actor);
      const note =
        payload?.note ||
        `Job dibuka kembali dari ${source} (status ${restored.status})`;
      events.push(
        makeJobEvent(
          restoreId,
          "reopened",
          who ? `${note} · oleh ${who}` : note,
          actor
        )
      );
      pushAudit(
        "reopen",
        `${restored.title} · ${restored.unit} · restored from ${source}`
      );

      writeSheet(wb, SHEETS.technicians, TECH_HEADERS, techs.map(techToRow));
      writeSheet(wb, SHEETS.jobs, JOB_HEADERS, jobs.map(jobToRow));
      writeSheet(wb, SHEETS.assignees, ASSIGNEE_HEADERS, assignees.map(assigneeToRow));
      writeSheet(wb, SHEETS.steps, STEP_HEADERS, steps.map(stepToRow));
      writeSheet(wb, SHEETS.events, EVENT_HEADERS, events.map(eventToRow));
      writeSheet(wb, SHEETS.handovers, HANDOVER_HEADERS, handovers.map(handoverToRow));
      writeSheet(wb, SHEETS.partLoans, PART_LOAN_HEADERS, partLoans.map(partLoanToRow));
      writeSheet(wb, SHEETS.audit, AUDIT_HEADERS, audits.map(auditToRow));
      await saveWorkbook(wb);
      return enrichJob(
        restored,
        techs,
        steps,
        events,
        assignees,
        handovers,
        partLoans
      );
    }

    const job = jobs.find((j) => j.id === jobId);
    if (!job) throw new Error("Job not found");

    const jobAssigneeCount = assigneesForJob(assignees, jobId).length;
    if (action === "assign") {
      assertAssignPermission(job, actor, jobAssigneeCount);
    } else if (action === "delegate" || action === "undelegate") {
      assertDelegatePermission(job, actor);
    } else if (
      [
        "start",
        "pause",
        "resume",
        "start_step",
        "start_steps",
        "set_step_technicians",
        "complete",
      ].includes(action)
    ) {
      assertProgressPermission(job, actor, jobAssigneeCount);
    } else if (action === "cancel") {
      assertJobManagePermission(job, actor, jobAssigneeCount);
    } else if (action === "edit_step_note") {
      if (
        !["queued", "assigned", "in_progress", "paused"].includes(job.status)
      ) {
        throw new Error("Catatan step tidak bisa diubah setelah job selesai");
      }
      const level = (actor?.user_level || "guest") as AccessLevel;
      if (
        !canEditExistingStepNote(
          level,
          actor?.user_id,
          job,
          jobAssigneeCount
        )
      ) {
        throw new Error(
          "Hanya pengendali job (foreman) yang boleh mengubah catatan yang sudah tersimpan"
        );
      }
    }

    const actorTechnicianId = technicianIdForUser(actor?.user_id, techs);
    const actorTechnicianName =
      techs.find((t) => t.id === actorTechnicianId)?.name || "";
    const assertStepEvidencePermission = (step: JobStep) => {
      const assignedIds = assignedIdsFromAssignees(job, assignees);
      const level = (actor?.user_level || "guest") as AccessLevel;
      if (
        !canEditStepEvidence(
          level,
          actor?.user_id,
          job,
          step,
          assignedIds,
          actorTechnicianId,
          jobAssigneeCount
        )
      ) {
        throw new Error(
          "Hanya teknisi yang dipilih di step ini (setelah login), atau pengendali job, yang boleh mengubah catatan/foto"
        );
      }
    };

    const beforeBundle = buildJobChangeBundle(
      jobId,
      jobs,
      steps,
      assignees,
      handovers,
      partLoans,
      techs
    );

    const pushEvent = (type: JobEventType, note: string) => {
      const who = formatActorLabel(actor);
      const stamped = who ? `${note} · oleh ${who}` : note;
      events.push(makeJobEvent(jobId, type, stamped, actor));
    };

    const jobSteps = () =>
      steps.filter((s) => s.job_id === jobId).sort((a, b) => a.order - b.order);

    if (action === "assign") {
      const ids = Array.from(
        new Set(
          (payload?.technician_ids?.length
            ? payload.technician_ids
            : payload?.technician_id
              ? [payload.technician_id]
              : []
          ).map(String).filter(Boolean)
        )
      );
      if (ids.length === 0) throw new Error("Pilih minimal 1 teknisi");
      const assignable = ["queued", "assigned", "in_progress", "paused"];
      if (!assignable.includes(job.status)) {
        throw new Error("Job tidak bisa di-assign pada status ini");
      }

      const selected = ids.map((id) => {
        const tech = techs.find((t) => t.id === id);
        if (!tech) throw new Error(`Technician ${id} not found`);
        return tech;
      });

      for (const tech of selected) {
        const onThisJob = tech.current_job_id === job.id;
        if (!onThisJob && tech.status !== "available") {
          throw new Error(`${tech.name} tidak available`);
        }
      }

      const prevStatus = job.status;
      const previousAssignedIds = assignedIdsFromAssignees(job, assignees);
      if (["in_progress", "paused"].includes(prevStatus)) {
        for (const step of jobSteps()) {
          if (step.status === "in_progress") {
            step.technician_ids = mergeInProgressStepTechnicians(
              step,
              previousAssignedIds,
              ids
            );
          } else if (step.status === "done") {
            stampEmptyTechnicianIds(step, previousAssignedIds);
          }
        }
      }

      // Release previous assignees on this job
      releaseTechsFromJob(techs, job.id);
      assignees = assignees.filter((a) => a.job_id !== job.id);

      const now = nowIso();
      selected.forEach((tech, index) => {
        tech.status = "busy";
        tech.current_job_id = job.id;
        assignees.push({
          id: uuidv4(),
          job_id: job.id,
          technician_id: tech.id,
          assigned_at: now,
          is_lead: index === 0 ? "1" : "0",
        });
      });

      job.technician_id = selected[0].id;
      // Keep progress status; only promote queued → assigned
      if (prevStatus === "queued") {
        job.status = "assigned";
      }
      const names = selected.map((t) => t.name).join(", ");
      pushEvent(
        "assigned",
        ["in_progress", "paused"].includes(prevStatus)
          ? `Teknisi diubah: ${names}`
          : `Diassign ke ${names}`
      );
      setJobAssigner(job, actor);
    }

    if (action === "delegate") {
      if (!job.assigned_by_user_id) {
        throw new Error("Delegasi hanya setelah teknisi di-assign");
      }
      const targetId = String(payload?.delegate_user_id || "").trim();
      if (!targetId) throw new Error("Pilih foreman tujuan delegasi");
      if (targetId === actor?.user_id) {
        throw new Error("Tidak bisa delegasi ke diri sendiri");
      }
      const target = readUsers(wb).find(
        (u) => u.id === targetId && u.active === "1" && u.level === "foreman"
      );
      if (!target) {
        throw new Error("Delegasi hanya ke foreman aktif");
      }
      job.delegated_to_user_id = target.id;
      job.delegated_to_user_name = target.name || target.username;
      job.delegated_at = nowIso();
      job.delegated_by_user_id = actor?.user_id || "";
      pushEvent(
        "delegated",
        `Didelegasikan ke ${job.delegated_to_user_name}`
      );
    }

    if (action === "undelegate") {
      if (!job.delegated_to_user_id) {
        throw new Error("Job tidak sedang didelegasikan");
      }
      const prev = job.delegated_to_user_name || job.delegated_to_user_id;
      clearJobDelegation(job);
      pushEvent("undelegated", `Delegasi ke ${prev} dicabut`);
    }

    if (action === "start") {
      const jobAssignees = assigneesForJob(assignees, job.id);
      const assigneeIds =
        jobAssignees.length > 0
          ? jobAssignees.map((a) => a.technician_id)
          : job.technician_id
            ? [job.technician_id]
            : [];
      if (assigneeIds.length === 0) throw new Error("Assign teknisi dulu");
      if (job.status === "in_progress") {
        // Idempotent replay (offline outbox).
      } else if (!["assigned", "queued"].includes(job.status)) {
        throw new Error("Job tidak bisa di-start");
      } else {
      assigneeIds.forEach((id) => {
        const tech = techs.find((t) => t.id === id);
        if (!tech) throw new Error("Technician not found");
        if (job.status === "queued" && tech.status !== "available") {
          throw new Error(`${tech.name} tidak available`);
        }
        tech.status = "busy";
        tech.current_job_id = job.id;
      });
      if (!job.technician_id) job.technician_id = assigneeIds[0];
      job.status = "in_progress";
      const startedAt = clientTimeIso(payload?.started_at);
      job.started_at = startedAt;
      job.paused_at = "";
      const autoFirst =
        payload?.auto_start_first === true ||
        (payload?.step_mode === "sequential" &&
          payload?.auto_start_first !== false);
      if (autoFirst) {
        const first = jobSteps().find((s) => s.status === "pending");
        if (first) {
          first.status = "in_progress";
          first.started_at = startedAt;
          stampEmptyTechnicianIds(first, assigneeIds);
          pushEvent("step_started", first.name);
        }
      }
      pushEvent(
        "started",
        payload?.note ||
          (autoFirst
            ? "Pekerjaan dimulai (mode berurutan)"
            : "Pekerjaan dimulai (mode parallel)")
      );
      }
    }

    if (action === "pause") {
      if (job.status === "paused") {
        // Idempotent replay (offline outbox).
      } else if (job.status !== "in_progress") {
        throw new Error("Hanya job in_progress yang bisa di-pause");
      } else {
      const snapshots = payload?.step_snapshots || [];
      const byId = new Map(snapshots.map((s) => [s.id, s]));
      const pauseNow = Date.now();
      jobSteps().forEach((s) => {
        if (s.status !== "in_progress") return;
        const snap = byId.get(s.id);
        if (snap && Number.isFinite(snap.duration_sec)) {
          s.duration_sec = Math.max(0, Math.floor(snap.duration_sec));
          s.started_at = snap.started_at != null ? String(snap.started_at) : "";
          return;
        }
        if (s.started_at) {
          const started = new Date(s.started_at).getTime();
          s.duration_sec =
            Math.max(0, s.duration_sec || 0) +
            Math.max(0, Math.floor((pauseNow - started) / 1000));
          s.started_at = "";
        }
      });
      job.status = "paused";
      job.paused_at = payload?.paused_at || nowIso();
      pushEvent("paused", payload?.note || "Job dipause");
      }
    }

    if (action === "resume") {
      if (job.status === "in_progress" && !job.paused_at) {
        // Idempotent replay (offline outbox).
      } else if (job.status !== "paused") {
        throw new Error("Hanya job paused yang bisa di-resume");
      } else {
      if (
        typeof payload?.total_paused_sec === "number" &&
        Number.isFinite(payload.total_paused_sec)
      ) {
        job.total_paused_sec = Math.max(0, Math.floor(payload.total_paused_sec));
      } else {
        const pausedAt = job.paused_at ? new Date(job.paused_at).getTime() : Date.now();
        const extra = Math.max(0, Math.floor((Date.now() - pausedAt) / 1000));
        job.total_paused_sec = (job.total_paused_sec || 0) + extra;
      }
      job.paused_at = "";
      job.status = "in_progress";
      const resumeAt = payload?.resumed_at || nowIso();
      jobSteps().forEach((s) => {
        if (s.status === "in_progress" && !s.started_at) {
          s.started_at = resumeAt;
        }
      });
      pushEvent("resumed", payload?.note || "Job dilanjutkan");
      }
    }

    if (action === "start_step" || action === "start_steps") {
      if (job.status !== "in_progress") {
        throw new Error("Job harus in_progress untuk start step");
      }
      const ids = Array.from(
        new Set(
          (
            payload?.step_ids?.length
              ? payload.step_ids
              : payload?.step_id
                ? [payload.step_id]
                : []
          )
            .map(String)
            .filter(Boolean)
        )
      );
      if (ids.length === 0) throw new Error("Pilih minimal satu step");
      const startedAt = clientTimeIso(payload?.started_at);
      const startedNames: string[] = [];
      for (const stepId of ids) {
        const step = jobSteps().find((s) => s.id === stepId);
        if (!step) throw new Error(`Step tidak ditemukan: ${stepId}`);
        if (step.status === "in_progress" || step.status === "done") {
          continue;
        }
        if (step.status !== "pending") {
          throw new Error(`Step "${step.name}" bukan pending`);
        }
        step.status = "in_progress";
        step.started_at = startedAt;
        step.completed_at = "";
        stampEmptyTechnicianIds(
          step,
          assignedIdsFromAssignees(job, assignees)
        );
        startedNames.push(step.name);
      }
      if (startedNames.length > 0) {
        pushEvent(
          "step_started",
          startedNames.length === 1
            ? startedNames[0]
            : `Parallel start (${startedNames.length}): ${startedNames.join(", ")}`
        );
      }
    }

    if (action === "complete_step") {
      if (job.status !== "in_progress") throw new Error("Job harus in_progress");
      const stepId = String(payload?.step_id || "");
      const current = stepId
        ? jobSteps().find((s) => s.id === stepId)
        : jobSteps().find((s) => s.status === "in_progress");
      if (!current) throw new Error("Step tidak ditemukan");
      const level = (actor?.user_level || "guest") as AccessLevel;
      const assignedIds = assignedIdsFromAssignees(job, assignees);
      if (
        !canCompleteStep(
          level,
          actor?.user_id,
          job,
          current,
          assignedIds,
          actorTechnicianId,
          jobAssigneeCount
        )
      ) {
        throw new Error(
          "Hanya teknisi yang dipilih di step ini, atau pengendali job, yang boleh menandai step selesai"
        );
      }
      const canEditStepTechs = canOperateJobProgress(
        level,
        actor?.user_id,
        job,
        jobAssigneeCount
      );
      const applyStepTechs = () => {
        if (!canEditStepTechs) {
          stampEmptyTechnicianIds(current, assignedIds);
          return;
        }
        const nextTechIds = selectedStepTechnicianIds(
          payload?.technician_ids,
          assignedIds,
          parseStepTechnicianIds(current.technician_ids)
        );
        if (nextTechIds) current.technician_ids = nextTechIds;
        else stampEmptyTechnicianIds(current, assignedIds);
      };
      const wantAutoNext =
        payload?.auto_next === true ||
        (payload?.step_mode === "sequential" && payload?.auto_next !== false);
      const maybeAutoNext = () => {
        if (!wantAutoNext) return;
        if (jobSteps().some((s) => s.status === "in_progress")) return;
        const next = jobSteps().find((s) => s.status === "pending");
        if (!next) return;
        next.status = "in_progress";
        next.started_at = clientTimeIso(
          payload?.next_started_at || payload?.completed_at,
          current.completed_at || nowIso()
        );
        stampEmptyTechnicianIds(
          next,
          assignedIdsFromAssignees(job, assignees)
        );
        pushEvent("step_started", next.name);
      };
      if (current.status === "done") {
        // Idempotent replay: step already completed on server.
        await applyIncomingStepPhoto(current, payload);
        applyStepTechs();
        maybeAutoNext();
      } else if (current.status !== "in_progress") {
        throw new Error("Hanya step aktif yang bisa diselesaikan");
      } else {
      await applyIncomingStepPhoto(current, payload);
      appendNoteToStep(
        current,
        payload?.note,
        actor,
        actorTechnicianName,
        payload?.note_id
      );
      if (!stepHasPhoto(current)) {
        throw new Error(
          "Foto bukti pekerjaan wajib sebelum menyelesaikan step"
        );
      }
      if (!stepHasNote(current)) {
        throw new Error("Catatan step wajib sebelum menyelesaikan step");
      }
      stampStepEvidence(current, "photo", actor, actorTechnicianName);
      const now = Date.now();
      if (
        typeof payload?.duration_sec === "number" &&
        Number.isFinite(payload.duration_sec)
      ) {
        current.duration_sec = Math.max(0, Math.floor(payload.duration_sec));
      } else if (current.started_at) {
        current.duration_sec =
          Math.max(0, current.duration_sec || 0) +
          Math.max(0, Math.floor((now - new Date(current.started_at).getTime()) / 1000));
      }
      current.status = "done";
      current.completed_at = payload?.completed_at || nowIso();
      current.started_at =
        payload?.started_at || current.started_at || current.completed_at;
      applyStepTechs();
      pushEvent("step_completed", current.name);

      maybeAutoNext();
      }
    }

    if (action === "set_step_technicians") {
      if (
        !["queued", "assigned", "in_progress", "paused", "done"].includes(
          job.status
        )
      ) {
        throw new Error("Teknisi step tidak bisa diubah pada status ini");
      }
      const stepId = String(payload?.step_id || "");
      const step = jobSteps().find((s) => s.id === stepId);
      if (!step) throw new Error("Step tidak ditemukan");
      const assignedIds = assignedIdsFromAssignees(job, assignees);
      if (assignedIds.length === 0) {
        throw new Error("Assign teknisi dulu");
      }
      const nextTechIds = selectedStepTechnicianIds(
        payload?.technician_ids ?? [],
        assignedIds,
        parseStepTechnicianIds(step.technician_ids)
      );
      if (!nextTechIds) {
        throw new Error("Pilih minimal satu teknisi yang ditugaskan");
      }
      step.technician_ids = nextTechIds;
      const names = technicianNamesByIds(nextTechIds, techs);
      pushEvent(
        "updated",
        `Teknisi step ${step.order}. ${step.name}: ${names || "—"}`
      );
      pushAudit(
        "update",
        `Teknisi step ${step.order}. ${step.name}: ${names || "—"}`,
        step.id
      );
    }

    if (action === "set_step_note") {
      if (
        !["queued", "assigned", "in_progress", "paused", "done"].includes(
          job.status
        )
      ) {
        throw new Error("Catatan step tidak bisa diubah pada status ini");
      }
      const stepId = String(payload?.step_id || "");
      const step = jobSteps().find((s) => s.id === stepId);
      if (!step) throw new Error("Step tidak ditemukan");
      const nextNote = String(payload?.note ?? "").trim().slice(0, 4000);
      if (!nextNote) {
        throw new Error("Catatan step wajib diisi");
      }
      assertStepEvidencePermission(step);
      const noteId = String(payload?.note_id || "").trim();
      let savedFile:
        | { id: string; name: string; original_name: string }
        | undefined;
      if (String(payload?.file_base64 || "").trim()) {
        const id = noteId || `SN-${uuidv4().replace(/-/g, "").slice(0, 10)}`;
        savedFile = await saveStepNotePdfFromBase64(
          id,
          String(payload?.file_base64),
          payload?.file_mime,
          payload?.file_name
        );
        appendNoteToStep(
          step,
          nextNote,
          actor,
          actorTechnicianName,
          id,
          savedFile
        );
      } else {
        appendNoteToStep(
          step,
          nextNote,
          actor,
          actorTechnicianName,
          payload?.note_id
        );
      }
      const preview = nextNote
        ? nextNote.length > 80
          ? `${nextNote.slice(0, 80)}…`
          : nextNote
        : "(kosong)";
      pushEvent(
        "updated",
        `Catatan step ${step.order}. ${step.name}: ${preview}`
      );
      pushAudit(
        "update",
        `Catatan step ${step.order}. ${step.name}: ${preview}`,
        step.id
      );
    }

    if (action === "edit_step_note") {
      if (
        !["queued", "assigned", "in_progress", "paused"].includes(job.status)
      ) {
        throw new Error("Catatan step tidak bisa diubah setelah job selesai");
      }
      const stepId = String(payload?.step_id || "");
      const step = jobSteps().find((s) => s.id === stepId);
      if (!step) throw new Error("Step tidak ditemukan");
      const nextNote = String(payload?.note ?? "").trim().slice(0, 4000);
      if (!nextNote) {
        throw new Error("Catatan step wajib diisi");
      }
      const noteId = String(payload?.note_id || "").trim();
      if (!noteId) {
        throw new Error("Catatan step tidak ditemukan");
      }
      const changed = updateNoteOnStep(step, noteId, nextNote, actor);
      const fileChanged = await applyIncomingStepNotePdf(
        step,
        noteId,
        payload,
        actor
      );
      if (changed || fileChanged) {
        const preview =
          nextNote.length > 80 ? `${nextNote.slice(0, 80)}…` : nextNote;
        pushEvent(
          "updated",
          `Ubah catatan step ${step.order}. ${step.name}: ${preview}`
        );
        pushAudit(
          "update",
          `Ubah catatan step ${step.order}. ${step.name}: ${preview}`,
          step.id
        );
      }
    }

    if (action === "set_step_photo") {
      if (
        !["queued", "assigned", "in_progress", "paused"].includes(job.status)
      ) {
        throw new Error("Foto step tidak bisa diubah pada status ini");
      }
      const stepId = String(payload?.step_id || "");
      const step = jobSteps().find((s) => s.id === stepId);
      if (!step) throw new Error("Step tidak ditemukan");
      assertStepEvidencePermission(step);
      const saved = await applyIncomingStepPhoto(step, payload);
      if (!saved) {
        throw new Error("Pilih foto bukti pekerjaan");
      }
      stampStepEvidence(step, "photo", actor, actorTechnicianName);
      const count = parseStepPhotos(step.photos, step.photo_name).length;
      pushEvent(
        "updated",
        `Foto bukti step ${step.order}. ${step.name} (${count})`
      );
      pushAudit(
        "update",
        `Foto bukti step ${step.order}. ${step.name} (${count})`,
        step.id
      );
    }

    if (action === "complete") {
      if (!["in_progress", "paused"].includes(job.status)) {
        throw new Error("Job tidak bisa diselesaikan dari status ini");
      }
      if (job.status === "paused" && job.paused_at) {
        const extra = Math.max(
          0,
          Math.floor((Date.now() - new Date(job.paused_at).getTime()) / 1000)
        );
        job.total_paused_sec = (job.total_paused_sec || 0) + extra;
        job.paused_at = "";
      }
      const now = Date.now();
      const snapshots = payload?.step_snapshots || [];
      const byId = new Map(snapshots.map((s) => [s.id, s]));
      const completeAssignedIds = assignedIdsFromAssignees(job, assignees);
      const missingPhoto = jobSteps().filter(
        (s) => s.status !== "done" && !stepHasPhoto(s)
      );
      if (missingPhoto.length) {
        const labels = missingPhoto
          .map((s) => `${s.order}. ${s.name}`)
          .join(", ");
        throw new Error(
          `Lengkapi foto bukti dulu untuk step: ${labels}`
        );
      }
      const missingNote = jobSteps().filter(
        (s) => s.status !== "done" && !stepHasNote(s)
      );
      if (missingNote.length) {
        const labels = missingNote
          .map((s) => `${s.order}. ${s.name}`)
          .join(", ");
        throw new Error(
          `Lengkapi catatan step dulu untuk step: ${labels}`
        );
      }
      const openHandovers = handovers.filter(
        (h) => h.job_id === jobId && h.done !== "1"
      );
      if (openHandovers.length) {
        const labels = openHandovers
          .map((h) => `#${h.order} ${h.title}`)
          .join(", ");
        throw new Error(
          `Selesaikan handover dulu (DONE masih No): ${labels}`
        );
      }
      jobSteps().forEach((s) => {
        if (s.status !== "done") {
          if (s.status === "in_progress") {
            stampEmptyTechnicianIds(s, completeAssignedIds);
          }
          const snap = byId.get(s.id);
          if (snap && Number.isFinite(snap.duration_sec)) {
            s.duration_sec = Math.max(0, Math.floor(snap.duration_sec));
          } else if (s.status === "in_progress" && s.started_at) {
            s.duration_sec =
              Math.max(0, s.duration_sec || 0) +
              Math.max(
                0,
                Math.floor((now - new Date(s.started_at).getTime()) / 1000)
              );
          }
          s.status = "done";
          s.completed_at = s.completed_at || payload?.completed_at || nowIso();
        }
      });
      job.status = "done";
      job.completed_at = payload?.completed_at || nowIso();
      releaseTechsFromJob(techs, job.id);
      pushEvent("completed", payload?.note || "Job selesai");

      const archivedAt = nowIso();
      const jobStepsSnap = steps.filter((s) => s.job_id === jobId);
      const jobEventsSnap = events.filter((e) => e.job_id === jobId);
      const jobAssigneesSnap = assignees.filter((a) => a.job_id === jobId);
      const jobHandoversSnap = handovers.filter((h) => h.job_id === jobId);
      const jobPartLoansSnap = partLoans.filter((p) => p.job_id === jobId);

      await archiveCompletedJob({
        job: { ...job },
        steps: jobStepsSnap.map((s) => ({ ...s })),
        events: jobEventsSnap.map((e) => ({ ...e })),
        assignees: jobAssigneesSnap.map((a) => ({ ...a })),
        handovers: jobHandoversSnap.map((h) => ({ ...h })),
        part_loans: jobPartLoansSnap.map((p) => ({ ...p })),
        technicians: techs,
        actor,
        archived_at: archivedAt,
      });

      pushAudit(
        "complete",
        `${job.title} · ${job.unit} · archived to completed (database)`
      );

      jobs = jobs.filter((j) => j.id !== jobId);
      steps = steps.filter((s) => s.job_id !== jobId);
      events = events.filter((e) => e.job_id !== jobId);
      assignees = assignees.filter((a) => a.job_id !== jobId);
      handovers = handovers.filter((h) => h.job_id !== jobId);
      partLoans = partLoans.filter((p) => p.job_id !== jobId);

      writeSheet(wb, SHEETS.technicians, TECH_HEADERS, techs.map(techToRow));
      writeSheet(wb, SHEETS.jobs, JOB_HEADERS, jobs.map(jobToRow));
      writeSheet(wb, SHEETS.assignees, ASSIGNEE_HEADERS, assignees.map(assigneeToRow));
      writeSheet(wb, SHEETS.steps, STEP_HEADERS, steps.map(stepToRow));
      writeSheet(wb, SHEETS.events, EVENT_HEADERS, events.map(eventToRow));
      writeSheet(wb, SHEETS.handovers, HANDOVER_HEADERS, handovers.map(handoverToRow));
      writeSheet(wb, SHEETS.partLoans, PART_LOAN_HEADERS, partLoans.map(partLoanToRow));
      writeSheet(wb, SHEETS.audit, AUDIT_HEADERS, audits.map(auditToRow));
      await appendJobChangeBackup({
        action: "complete",
        entity: "job",
        entity_id: jobId,
        job_id: jobId,
        summary: `Complete job ${job.title} · ${job.unit}`,
        before: beforeBundle,
        after: {
          job: { ...job },
          meta: { archived_to: "completed (database)" },
        },
        actor,
        at: archivedAt,
      });
      await saveWorkbook(wb);

      return {
        ...enrichJob(
          job,
          techs,
          jobStepsSnap,
          jobEventsSnap,
          jobAssigneesSnap,
          jobHandoversSnap,
          jobPartLoansSnap
        ),
        from_archive: true,
      };
    }

    if (action === "cancel") {
      if (["done", "cancelled"].includes(job.status)) {
        throw new Error("Job sudah selesai/dibatalkan");
      }
      job.status = "cancelled";
      job.completed_at = nowIso();
      releaseTechsFromJob(techs, job.id);
      pushEvent("cancelled", payload?.note || "Job dibatalkan");

      const archivedAt = nowIso();
      const jobStepsSnap = steps.filter((s) => s.job_id === jobId);
      const jobEventsSnap = events.filter((e) => e.job_id === jobId);
      const jobAssigneesSnap = assignees.filter((a) => a.job_id === jobId);
      const jobHandoversSnap = handovers.filter((h) => h.job_id === jobId);
      const jobPartLoansSnap = partLoans.filter((p) => p.job_id === jobId);

      await archiveCancelledJob({
        job: { ...job },
        steps: jobStepsSnap.map((s) => ({ ...s })),
        events: jobEventsSnap.map((e) => ({ ...e })),
        assignees: jobAssigneesSnap.map((a) => ({ ...a })),
        handovers: jobHandoversSnap.map((h) => ({ ...h })),
        part_loans: jobPartLoansSnap.map((p) => ({ ...p })),
        technicians: techs,
        actor,
        archived_at: archivedAt,
      });

      pushAudit(
        "cancel",
        `${job.title} · ${job.unit} · archived to cancelled (database)`
      );

      jobs = jobs.filter((j) => j.id !== jobId);
      steps = steps.filter((s) => s.job_id !== jobId);
      events = events.filter((e) => e.job_id !== jobId);
      assignees = assignees.filter((a) => a.job_id !== jobId);
      handovers = handovers.filter((h) => h.job_id !== jobId);
      partLoans = partLoans.filter((p) => p.job_id !== jobId);

      writeSheet(wb, SHEETS.technicians, TECH_HEADERS, techs.map(techToRow));
      writeSheet(wb, SHEETS.jobs, JOB_HEADERS, jobs.map(jobToRow));
      writeSheet(wb, SHEETS.assignees, ASSIGNEE_HEADERS, assignees.map(assigneeToRow));
      writeSheet(wb, SHEETS.steps, STEP_HEADERS, steps.map(stepToRow));
      writeSheet(wb, SHEETS.events, EVENT_HEADERS, events.map(eventToRow));
      writeSheet(wb, SHEETS.handovers, HANDOVER_HEADERS, handovers.map(handoverToRow));
      writeSheet(wb, SHEETS.partLoans, PART_LOAN_HEADERS, partLoans.map(partLoanToRow));
      writeSheet(wb, SHEETS.audit, AUDIT_HEADERS, audits.map(auditToRow));
      await appendJobChangeBackup({
        action: "cancel",
        entity: "job",
        entity_id: jobId,
        job_id: jobId,
        summary: `Cancel job ${job.title} · ${job.unit}`,
        before: beforeBundle,
        after: {
          job: { ...job },
          meta: { archived_to: "cancelled (database)" },
        },
        actor,
        at: archivedAt,
      });
      await saveWorkbook(wb);

      return {
        ...enrichJob(
          job,
          techs,
          jobStepsSnap,
          jobEventsSnap,
          jobAssigneesSnap,
          jobHandoversSnap,
          jobPartLoansSnap
        ),
        from_archive: true,
      };
    }

    pushAudit(
      action,
      `${job.title} · ${job.unit} · status ${job.status}${
        payload?.note ? ` · ${payload.note}` : ""
      }`
    );

    writeSheet(wb, SHEETS.technicians, TECH_HEADERS, techs.map(techToRow));
    writeSheet(wb, SHEETS.jobs, JOB_HEADERS, jobs.map(jobToRow));
    writeSheet(wb, SHEETS.assignees, ASSIGNEE_HEADERS, assignees.map(assigneeToRow));
    writeSheet(wb, SHEETS.steps, STEP_HEADERS, steps.map(stepToRow));
    writeSheet(wb, SHEETS.events, EVENT_HEADERS, events.map(eventToRow));
    writeSheet(wb, SHEETS.audit, AUDIT_HEADERS, audits.map(auditToRow));
    await appendJobChangeBackup({
      action,
      entity: "job",
      entity_id: jobId,
      job_id: jobId,
      summary: `${action} · ${job.title} · status ${job.status}`,
      before: beforeBundle,
      after: buildJobChangeBundle(
        jobId,
        jobs,
        steps,
        assignees,
        handovers,
        partLoans,
        techs
      ),
      actor,
    });
    await saveWorkbook(wb);
    return enrichJob(job, techs, steps, events, assignees, handovers, partLoans);
  });
}

/** Restore workshop state from backup-jobs.xlsx ChangeLog entry (superuser undo). */
export async function undoJobChange(
  changeId: string,
  actor?: AuditActor | null
): Promise<{ ok: true; summary: string }> {
  const entry = await getJobChangeBackup(changeId);
  if (!entry) throw new Error("Entri backup tidak ditemukan");
  if (entry.undone === "1") throw new Error("Entri backup sudah di-undo");

  const before = parseBundle(entry.before_json);
  const after = parseBundle(entry.after_json);

  return withDbLock(async () => {
    const wb = await loadWorkbook();
    let jobs = readRows(getSheet(wb, SHEETS.jobs)).map(mapJob);
    let steps = readRows(getSheet(wb, SHEETS.steps)).map(mapStep);
    let events = readRows(getSheet(wb, SHEETS.events)).map(mapEvent);
    const audits = loadAuditLog(wb);
    let assignees = loadAssignees(wb, jobs);
    let handovers = loadHandovers(wb);
    let partLoans = loadPartLoans(wb);
    const techs = readRows(getSheet(wb, SHEETS.technicians)).map(mapTechnician);

    const applyTechSnap = (list?: JobChangeBundle["technicians"]) => {
      if (!list) return;
      for (const snap of list) {
        const tech = techs.find((t) => t.id === snap.id);
        if (!tech) continue;
        tech.status = snap.status;
        tech.current_job_id = snap.current_job_id;
      }
    };

    const restoreJobBundle = (bundle: JobChangeBundle) => {
      const jobId = bundle.job?.id || entry.job_id;
      if (!jobId) throw new Error("Backup tidak punya job_id");

      jobs = jobs.filter((j) => j.id !== jobId);
      steps = steps.filter((s) => s.job_id !== jobId);
      assignees = assignees.filter((a) => a.job_id !== jobId);
      handovers = handovers.filter((h) => h.job_id !== jobId);
      partLoans = partLoans.filter((p) => p.job_id !== jobId);

      if (bundle.job) {
        jobs.push({ ...bundle.job });
        steps.push(...(bundle.steps || []).map((s) => ({ ...s })));
        assignees.push(...(bundle.assignees || []).map((a) => ({ ...a })));
        handovers.push(...(bundle.handovers || []).map((h) => ({ ...h })));
        partLoans.push(...(bundle.part_loans || []).map((p) => ({ ...p })));
      }
      applyTechSnap(bundle.technicians);
    };

    if (entry.entity === "job_handover") {
      if (entry.action === "create" && after?.handover) {
        handovers = handovers.filter((h) => h.id !== after.handover!.id);
      } else if (entry.action === "delete" && before?.handover) {
        if (!handovers.some((h) => h.id === before.handover!.id)) {
          handovers.push({ ...before.handover });
        }
      } else if (entry.action === "update" && before?.handover) {
        const idx = handovers.findIndex((h) => h.id === before.handover!.id);
        if (idx >= 0) handovers[idx] = { ...before.handover };
        else handovers.push({ ...before.handover });
      } else {
        throw new Error("Snapshot handover tidak lengkap untuk undo");
      }
    } else if (entry.entity === "job_part_loan") {
      if (entry.action === "create" && after?.part_loan) {
        partLoans = partLoans.filter((p) => p.id !== after.part_loan!.id);
      } else if (entry.action === "delete" && before?.part_loan) {
        if (!partLoans.some((p) => p.id === before.part_loan!.id)) {
          partLoans.push({ ...before.part_loan });
        }
      } else if (entry.action === "update" && before?.part_loan) {
        const idx = partLoans.findIndex((p) => p.id === before.part_loan!.id);
        if (idx >= 0) partLoans[idx] = { ...before.part_loan };
        else partLoans.push({ ...before.part_loan });
      } else {
        throw new Error("Snapshot part loan tidak lengkap untuk undo");
      }
    } else if (entry.entity === "job") {
      if (entry.action === "create") {
        const id = entry.job_id || after?.job?.id;
        if (!id) throw new Error("Tidak ada job untuk di-undo create");
        releaseTechsFromJob(techs, id);
        jobs = jobs.filter((j) => j.id !== id);
        steps = steps.filter((s) => s.job_id !== id);
        events = events.filter((e) => e.job_id !== id);
        assignees = assignees.filter((a) => a.job_id !== id);
        handovers = handovers.filter((h) => h.job_id !== id);
        partLoans = partLoans.filter((p) => p.job_id !== id);
      } else if (
        entry.action === "complete" ||
        entry.action === "cancel" ||
        entry.action === "delete"
      ) {
        if (!before?.job) {
          throw new Error("Snapshot before tidak ada untuk undo");
        }
        // Drop orphan archive copy if present
        if (entry.action === "complete") {
          await takeCompletedJobFromArchive(entry.job_id);
        } else if (entry.action === "cancel") {
          await takeCancelledJobFromArchive(entry.job_id);
        }
        restoreJobBundle(before);
      } else {
        if (!before) throw new Error("Snapshot before tidak ada untuk undo");
        restoreJobBundle(before);
      }
    } else {
      throw new Error(`Entity ${entry.entity} belum didukung undo`);
    }

    const at = nowIso();
    audits.push(
      makeAuditEntry({
        action: "undo",
        entity: entry.entity,
        entity_id: entry.entity_id,
        detail: `Undo ${entry.action}: ${entry.summary}`,
        actor,
        at,
      })
    );

    writeSheet(wb, SHEETS.technicians, TECH_HEADERS, techs.map(techToRow));
    writeSheet(wb, SHEETS.jobs, JOB_HEADERS, jobs.map(jobToRow));
    writeSheet(wb, SHEETS.assignees, ASSIGNEE_HEADERS, assignees.map(assigneeToRow));
    writeSheet(wb, SHEETS.steps, STEP_HEADERS, steps.map(stepToRow));
    writeSheet(wb, SHEETS.events, EVENT_HEADERS, events.map(eventToRow));
    writeSheet(wb, SHEETS.handovers, HANDOVER_HEADERS, handovers.map(handoverToRow));
    writeSheet(wb, SHEETS.partLoans, PART_LOAN_HEADERS, partLoans.map(partLoanToRow));
    writeSheet(wb, SHEETS.audit, AUDIT_HEADERS, audits.map(auditToRow));
    await saveWorkbook(wb);
    await markJobChangeBackupUndone(changeId, actor);
    return { ok: true as const, summary: entry.summary };
  });
}

export { listJobChangeBackups } from "./job-change-backup";

function loadAttendance(wb: MysqlWorkbook): Attendance[] {
  return readRows(getSheet(wb, SHEETS.attendance))
    .map(mapAttendance)
    .filter((a) => a.id && a.date);
}

function normalizeName(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Accept YYYY-MM-DD, DD.MM.YYYY, DD/MM/YYYY, or Date. */
function normalizeAttendanceDate(raw: unknown): string {
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    return raw.toISOString().slice(0, 10);
  }
  const s = String(raw ?? "").trim();
  if (!s) return "";
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  if (m) {
    const dd = m[1].padStart(2, "0");
    const mm = m[2].padStart(2, "0");
    return `${m[3]}-${mm}-${dd}`;
  }
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  return "";
}

function formatClockValue(raw: unknown): string {
  if (raw == null || raw === "") return "";
  if (raw instanceof Date) {
    // Excel empty/midnight time cells often serialize as 1899-12-30 00:00
    if (raw.getFullYear() < 1901) {
      const hh = String(raw.getHours()).padStart(2, "0");
      const mm = String(raw.getMinutes()).padStart(2, "0");
      return `${hh}:${mm}`;
    }
    const hh = String(raw.getHours()).padStart(2, "0");
    const mm = String(raw.getMinutes()).padStart(2, "0");
    return `${hh}:${mm}`;
  }
  if (typeof raw === "number") {
    if (raw === 0) return "00:00";
    if (raw > 0 && raw < 1) {
      const totalMin = Math.round(raw * 24 * 60);
      const hh = String(Math.floor(totalMin / 60) % 24).padStart(2, "0");
      const mm = String(totalMin % 60).padStart(2, "0");
      return `${hh}:${mm}`;
    }
  }
  const s = String(raw).trim();
  if (!s) return "";
  if (/12:00:00\s*AM/i.test(s) || /^12:00\s*AM$/i.test(s)) return "00:00";
  if (s.startsWith("1899-12-30")) {
    const iso = s.match(/T(\d{2}):(\d{2})/);
    return iso ? `${iso[1]}:${iso[2]}` : "00:00";
  }
  const iso = s.match(/T(\d{2}):(\d{2})/);
  if (iso) return `${iso[1]}:${iso[2]}`;
  const hm = s.match(/^(\d{1,2}):(\d{2})(?::\d{2})?/);
  if (hm) return `${hm[1].padStart(2, "0")}:${hm[2]}`;
  return s.slice(0, 16);
}

/** Clock In 00:00 / 12:00 AM (Excel midnight punch). Empty string = no value. */
function isMidnightClock(checkIn: string): boolean {
  const s = checkIn.trim().toLowerCase();
  if (!s) return false;
  if (/^00:00(:00)?$/.test(s)) return true;
  if (/^12:00(:00)?\s*am$/.test(s)) return true;
  return false;
}

function shouldForceTechOffline(dws: string, checkIn: string): boolean {
  return dws.trim().toUpperCase() === "OFF" || isMidnightClock(checkIn);
}

function deriveAttendanceStatus(input: {
  dws: string;
  absence: string;
  attendanceType: string;
  checkIn: string;
}): AttendanceStatus {
  const abs = input.absence.toLowerCase();
  if (abs.includes("sick") || abs.includes("sakit")) return "sakit";
  if (
    abs.includes("leave") ||
    abs.includes("izin") ||
    abs.includes("break") ||
    abs.includes("cuti")
  ) {
    return "izin";
  }
  if (abs) return "izin";

  if (shouldForceTechOffline(input.dws, input.checkIn)) return "off";

  const att = input.attendanceType.toLowerCase();
  if (att) return "hadir";
  if (input.checkIn && !isMidnightClock(input.checkIn)) return "hadir";

  const dws = input.dws.trim().toUpperCase();
  if (!dws || dws === "OFF") return "off";
  return "hadir";
}

function findTechForAttendance(
  techs: Technician[],
  pernr: string,
  name: string
): Technician | undefined {
  const p = pernr.trim();
  if (p) {
    const byPernr = techs.find((t) => t.sn.trim() === p);
    if (byPernr) return byPernr;
  }
  const n = normalizeName(name);
  if (!n) return undefined;
  return techs.find((t) => normalizeName(t.name) === n);
}

export async function createAttendance(input: {
  id?: string;
  date: string;
  technician_id?: string;
  technician_name: string;
  pernr?: string;
  status: AttendanceStatus;
  dws?: string;
  check_in?: string;
  check_out?: string;
  absence?: string;
  note?: string;
}): Promise<Attendance> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    const techs = readRows(getSheet(wb, SHEETS.technicians)).map(mapTechnician);
    const rows = loadAttendance(wb);
    const requestedId = String(input.id || "").trim();
    if (requestedId) {
      const existing = rows.find((a) => a.id === requestedId);
      if (existing) return existing;
    }
    const date = normalizeAttendanceDate(input.date);
    if (!date) throw new Error("Tanggal wajib diisi");
    const status = input.status;
    const allowed: AttendanceStatus[] = ["hadir", "izin", "sakit", "off", "alpha"];
    if (!allowed.includes(status)) throw new Error("Status tidak valid");

    const tech =
      (input.technician_id
        ? techs.find((t) => t.id === input.technician_id)
        : undefined) ||
      findTechForAttendance(techs, input.pernr || "", input.technician_name);

    const pernr = (input.pernr || tech?.sn || "").trim();
    const name = (input.technician_name || tech?.name || "").trim();
    if (!name) throw new Error("Nama teknisi wajib diisi");

    const dup = rows.find(
      (a) =>
        a.date === date &&
        ((pernr && a.pernr === pernr) ||
          (tech && a.technician_id === tech.id) ||
          normalizeName(a.technician_name) === normalizeName(name))
    );
    if (dup) throw new Error("Data hadir untuk teknisi & tanggal ini sudah ada");

    const row: Attendance = {
      id: requestedId || `A-${uuidv4().slice(0, 8)}`,
      date,
      technician_id: tech?.id || "",
      technician_name: name,
      pernr,
      status,
      dws: (input.dws || "").trim(),
      check_in: (input.check_in || "").trim(),
      check_out: (input.check_out || "").trim(),
      absence: (input.absence || "").trim(),
      note: (input.note || "").trim(),
    };
    rows.push(row);
    writeSheet(wb, SHEETS.attendance, ATTENDANCE_HEADERS, rows.map(attendanceToRow));
    await saveWorkbook(wb);
    return row;
  });
}

export async function updateAttendance(
  id: string,
  input: {
    date: string;
    technician_id?: string;
    technician_name: string;
    pernr?: string;
    status: AttendanceStatus;
    dws?: string;
    check_in?: string;
    check_out?: string;
    absence?: string;
    note?: string;
  }
): Promise<Attendance> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    const techs = readRows(getSheet(wb, SHEETS.technicians)).map(mapTechnician);
    const rows = loadAttendance(wb);
    const row = rows.find((a) => a.id === id);
    if (!row) throw new Error("Data hadir tidak ditemukan");

    const date = normalizeAttendanceDate(input.date);
    if (!date) throw new Error("Tanggal wajib diisi");
    const allowed: AttendanceStatus[] = ["hadir", "izin", "sakit", "off", "alpha"];
    if (!allowed.includes(input.status)) throw new Error("Status tidak valid");

    const tech =
      (input.technician_id
        ? techs.find((t) => t.id === input.technician_id)
        : undefined) ||
      findTechForAttendance(techs, input.pernr || "", input.technician_name);

    const pernr = (input.pernr || tech?.sn || "").trim();
    const name = (input.technician_name || tech?.name || "").trim();
    if (!name) throw new Error("Nama teknisi wajib diisi");

    const dup = rows.find(
      (a) =>
        a.id !== id &&
        a.date === date &&
        ((pernr && a.pernr === pernr) ||
          (tech && a.technician_id === tech.id) ||
          normalizeName(a.technician_name) === normalizeName(name))
    );
    if (dup) throw new Error("Data hadir untuk teknisi & tanggal ini sudah ada");

    row.date = date;
    row.technician_id = tech?.id || "";
    row.technician_name = name;
    row.pernr = pernr;
    row.status = input.status;
    row.dws = (input.dws || "").trim();
    row.check_in = (input.check_in || "").trim();
    row.check_out = (input.check_out || "").trim();
    row.absence = (input.absence || "").trim();
    row.note = (input.note || "").trim();

    writeSheet(wb, SHEETS.attendance, ATTENDANCE_HEADERS, rows.map(attendanceToRow));
    await saveWorkbook(wb);
    return row;
  });
}

export async function deleteAttendance(id: string): Promise<{ ok: true }> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    let rows = loadAttendance(wb);
    if (!rows.some((a) => a.id === id)) throw new Error("Data hadir tidak ditemukan");
    rows = rows.filter((a) => a.id !== id);
    writeSheet(wb, SHEETS.attendance, ATTENDANCE_HEADERS, rows.map(attendanceToRow));
    await saveWorkbook(wb);
    return { ok: true };
  });
}

export async function importAttendanceFromBuffer(
  buffer: ArrayBuffer | Buffer,
  opts?: { syncTechStatus?: boolean }
): Promise<{
  imported: number;
  updated: number;
  unmatched: string[];
  date: string;
  tech_available?: number;
  tech_offline?: number;
}> {
  return withDbLock(async () => {
    const src = new ExcelJS.Workbook();
    const bytes =
      buffer instanceof ArrayBuffer
        ? Buffer.from(new Uint8Array(buffer))
        : Buffer.from(buffer);
    // exceljs typings expect Buffer
    await src.xlsx.load(bytes as unknown as ExcelJS.Buffer);
    const ws = src.worksheets[0];
    if (!ws) throw new Error("File Excel kosong / tidak ada sheet");

    const found = findSheetHeader(ws, TECH_SN_HEADERS, TECH_NAME_HEADERS);
    let headerRow = found?.headerRow ?? 1;
    let map = found?.headerMap;
    if (!map) {
      map = {};
      ws.getRow(1).eachCell((cell, col) => {
        const key = cellStr(cell.value).trim().toLowerCase();
        if (key) map![key] = col;
      });
      headerRow = 1;
    }

    const col = (...names: string[]) => headerCol(map!, ...names);

    const cPernr = col(...TECH_SN_HEADERS);
    const cName = col(...TECH_NAME_HEADERS);
    const cDate = col("date", "tanggal");
    const cDws = col("dws", "dws text");
    const cClockIn = col("clock in", "jam masuk");
    const cClockOut = col("clock out", "jam keluar");
    const cAbsence = col("absence type text", "absence type", "keterangan absen");
    const cAtt = col("attendance type text", "attendance type");

    if (!cName && !cPernr) {
      throw new Error(
        'Kolom "Name Employee" / "Pernr" / "No. ID Badge" tidak ditemukan di file Excel'
      );
    }

    const wb = await loadWorkbook();
    const techs = readRows(getSheet(wb, SHEETS.technicians)).map(mapTechnician);
    const rows = loadAttendance(wb);
    const unmatched: string[] = [];
    const presentTechIds = new Set<string>();
    let imported = 0;
    let updated = 0;
    let primaryDate = "";
    let techAvailable = 0;
    let techOffline = 0;

    ws.eachRow((row, rowNumber) => {
      if (rowNumber <= headerRow) return;
      const pernr = cPernr ? cellStr(row.getCell(cPernr).value).trim() : "";
      const name = cName ? cellStr(row.getCell(cName).value).trim() : "";
      if (!pernr && !name) return;

      const dateRaw = cDate ? row.getCell(cDate).value : "";
      const date = normalizeAttendanceDate(dateRaw) || (cDate ? "" : nowIso().slice(0, 10));
      if (!date) return;
      if (!primaryDate) primaryDate = date;

      const dws = cDws ? cellStr(row.getCell(cDws).value).trim() : "";
      const absence = cAbsence ? cellStr(row.getCell(cAbsence).value).trim() : "";
      const attendanceType = cAtt ? cellStr(row.getCell(cAtt).value).trim() : "";
      const check_in = cClockIn
        ? formatClockValue(row.getCell(cClockIn).value)
        : "";
      const check_out = cClockOut
        ? formatClockValue(row.getCell(cClockOut).value)
        : "";
      const status = deriveAttendanceStatus({
        dws,
        absence,
        attendanceType,
        checkIn: check_in,
      });

      const tech = findTechForAttendance(techs, pernr, name);
      if (!tech) {
        unmatched.push(pernr ? `${pernr} — ${name || "?"}` : name);
      }

      const existing = rows.find(
        (a) =>
          a.date === date &&
          ((pernr && a.pernr === pernr) ||
            (tech && a.technician_id === tech.id) ||
            (name && normalizeName(a.technician_name) === normalizeName(name)))
      );

      if (existing) {
        existing.technician_id = tech?.id || existing.technician_id;
        existing.technician_name = name || tech?.name || existing.technician_name;
        existing.pernr = pernr || tech?.sn || existing.pernr;
        existing.status = status;
        existing.dws = dws;
        existing.check_in = check_in;
        existing.check_out = check_out;
        existing.absence = absence;
        existing.note = attendanceType;
        updated += 1;
      } else {
        rows.push({
          id: `A-${uuidv4().slice(0, 8)}`,
          date,
          technician_id: tech?.id || "",
          technician_name: name || tech?.name || "",
          pernr: pernr || tech?.sn || "",
          status,
          dws,
          check_in,
          check_out,
          absence,
          note: attendanceType,
        });
        imported += 1;
      }

      if (opts?.syncTechStatus && tech && tech.status !== "busy") {
        const forceOffline = shouldForceTechOffline(dws, check_in);
        if (!forceOffline && status === "hadir") {
          tech.status = "available";
          tech.current_job_id = "";
          presentTechIds.add(tech.id);
        } else {
          tech.status = "offline";
          tech.current_job_id = "";
        }
      }
    });

    if (imported + updated === 0) {
      throw new Error("Tidak ada baris data hadir yang bisa diimpor");
    }

    // Teknisi master yang tidak muncul sebagai "hadir" di file → offline
    if (opts?.syncTechStatus) {
      for (const tech of techs) {
        if (tech.status === "busy") continue;
        if (presentTechIds.has(tech.id)) {
          if (tech.status === "available") techAvailable += 1;
          continue;
        }
        if (tech.status !== "offline") {
          tech.status = "offline";
          tech.current_job_id = "";
        }
        techOffline += 1;
      }
    }

    writeSheet(wb, SHEETS.attendance, ATTENDANCE_HEADERS, rows.map(attendanceToRow));
    if (opts?.syncTechStatus) {
      writeSheet(wb, SHEETS.technicians, TECH_HEADERS, techs.map(techToRow));
    }
    await saveWorkbook(wb);
    return {
      imported,
      updated,
      unmatched: [...new Set(unmatched)].slice(0, 50),
      date: primaryDate,
      tech_available: opts?.syncTechStatus ? techAvailable : undefined,
      tech_offline: opts?.syncTechStatus ? techOffline : undefined,
    };
  });
}

/**
 * Meals Request / roster Excel → status board.
 * No. ID Badge (= SN/Pernr) ada di file → available (kecuali busy);
 * tidak ada di file → offline.
 * Juga menulis/meng-update baris Attendance (hadir) untuk yang match.
 */
export async function syncTechnicianPresenceFromBuffer(
  buffer: ArrayBuffer | Buffer,
  opts?: { date?: string }
): Promise<{
  badge_count: number;
  available: number;
  offline: number;
  busy_skipped: number;
  unmatched_badges: string[];
  attendance_upserted: number;
  date: string;
  sheet_used: string;
}> {
  return withDbLock(async () => {
    const src = new ExcelJS.Workbook();
    const bytes =
      buffer instanceof ArrayBuffer
        ? Buffer.from(new Uint8Array(buffer))
        : Buffer.from(buffer);
    await src.xlsx.load(bytes as unknown as ExcelJS.Buffer);

    const { badges, namesByBadge, sheetUsed } =
      extractPresenceBadgesFromWorkbook(src);
    if (badges.size === 0) {
      throw new Error(
        'Tidak ada No. ID Badge / Pernr di Excel. Pastikan ada kolom "No. ID Badge" (sheet Formula / shift).'
      );
    }

    const date =
      normalizeAttendanceDate(opts?.date) || nowIso().slice(0, 10);
    const wb = await loadWorkbook();
    const techs = readRows(getSheet(wb, SHEETS.technicians)).map(mapTechnician);
    const rows = loadAttendance(wb);

    let available = 0;
    let offline = 0;
    let busySkipped = 0;
    let attendanceUpserted = 0;
    const matchedBadgeKeys = new Set<string>();

    for (const tech of techs) {
      const snKey = tech.sn.trim().toLowerCase();
      const inMeals = Boolean(snKey && badges.has(snKey));
      if (inMeals) matchedBadgeKeys.add(snKey);

      if (tech.status === "busy") {
        busySkipped += 1;
        continue;
      }

      if (inMeals) {
        tech.status = "available";
        tech.current_job_id = "";
        available += 1;

        const name =
          namesByBadge.get(snKey) || tech.name || tech.sn;
        const existing = rows.find(
          (a) =>
            a.date === date &&
            ((tech.sn && a.pernr === tech.sn) || a.technician_id === tech.id)
        );
        if (existing) {
          existing.technician_id = tech.id;
          existing.technician_name = name;
          existing.pernr = tech.sn;
          existing.status = "hadir";
          existing.note = existing.note || "meals-request";
        } else {
          rows.push({
            id: `A-${uuidv4().slice(0, 8)}`,
            date,
            technician_id: tech.id,
            technician_name: name,
            pernr: tech.sn,
            status: "hadir",
            dws: "",
            check_in: "",
            check_out: "",
            absence: "",
            note: "meals-request",
          });
        }
        attendanceUpserted += 1;
      } else {
        tech.status = "offline";
        tech.current_job_id = "";
        offline += 1;
      }
    }

    const unmatched = [...badges]
      .filter((b) => !matchedBadgeKeys.has(b))
      .map((b) => {
        const name = namesByBadge.get(b);
        return name ? `${b} — ${name}` : b;
      })
      .slice(0, 50);

    writeSheet(wb, SHEETS.technicians, TECH_HEADERS, techs.map(techToRow));
    writeSheet(wb, SHEETS.attendance, ATTENDANCE_HEADERS, rows.map(attendanceToRow));
    await saveWorkbook(wb);

    return {
      badge_count: badges.size,
      available,
      offline,
      busy_skipped: busySkipped,
      unmatched_badges: unmatched,
      attendance_upserted: attendanceUpserted,
      date,
      sheet_used: sheetUsed || "(unknown)",
    };
  });
}

export async function listUsers(): Promise<AppUserPublic[]> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    return readUsers(wb)
      .map(toPublicUser)
      .sort((a, b) => a.username.localeCompare(b.username));
  });
}

export async function listForemanUsers(): Promise<AppUserPublic[]> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    return readUsers(wb)
      .filter((u) => u.level === "foreman" && u.active === "1")
      .map(toPublicUser)
      .sort((a, b) => a.username.localeCompare(b.username));
  });
}

export type TechnicianUserCandidateRow = AppUserPublic & {
  /** Technician master id if this login is already linked. */
  technician_id?: string;
  already_linked: boolean;
};

/** Active teknisi login accounts (optionally including ones already linked). */
export async function listTechnicianCandidateUsers(opts?: {
  includeLinked?: boolean;
}): Promise<TechnicianUserCandidateRow[]> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    const techs = readRows(getSheet(wb, SHEETS.technicians)).map(mapTechnician);
    const techIdByUser = new Map<string, string>();
    for (const t of techs) {
      const uid = String(t.user_id || "").trim();
      if (uid && !techIdByUser.has(uid)) techIdByUser.set(uid, t.id);
    }
    const includeLinked = opts?.includeLinked !== false;
    return readUsers(wb)
      .filter((u) => u.level === "teknisi" && u.active === "1")
      .map((u) => {
        const publicUser = toPublicUser(u);
        const technician_id = techIdByUser.get(u.id) || "";
        const already_linked = Boolean(technician_id);
        return {
          ...publicUser,
          technician_id: technician_id || undefined,
          already_linked,
        };
      })
      .filter((u) => includeLinked || !u.already_linked)
      .sort((a, b) => {
        // Available (not linked) first, then by name.
        if (a.already_linked !== b.already_linked) {
          return a.already_linked ? 1 : -1;
        }
        const an = (a.name || a.username).toLowerCase();
        const bn = (b.name || b.username).toLowerCase();
        return an.localeCompare(bn) || a.username.localeCompare(b.username);
      });
  });
}

export async function listHandoverRecipientUsers(opts?: {
  /** When true, include inactive foreman/teknisi (for shift lookup on historical handovers). */
  includeInactive?: boolean;
}): Promise<AppUserPublic[]> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    const includeInactive = Boolean(opts?.includeInactive);
    return readUsers(wb)
      .filter(
        (u) =>
          (includeInactive || u.active === "1") &&
          (u.level === "foreman" || u.level === "teknisi")
      )
      .map(toPublicUser)
      .sort((a, b) => {
        const rank = (level: string) => (level === "teknisi" ? 0 : 1);
        const byRole = rank(a.level) - rank(b.level);
        if (byRole !== 0) return byRole;
        const an = (a.name || a.username).toLowerCase();
        const bn = (b.name || b.username).toLowerCase();
        return an.localeCompare(bn) || a.username.localeCompare(b.username);
      });
  });
}

export async function authenticateUser(
  username: string,
  password: string
): Promise<AppUserPublic | null> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    const users = readUsers(wb);
    const user = users.find(
      (u) =>
        u.username.toLowerCase() === username.trim().toLowerCase() &&
        u.active === "1"
    );
    if (!user) {
      return null;
    }
    const wasPlain = needsPasswordHash(user.password);
    if (!(await verifyPassword(password, user.password))) {
      return null;
    }
    if (wasPlain) {
      user.password = await hashPassword(password);
      writeSheet(
        wb,
        SHEETS.users,
        USER_HEADERS,
        users.map((u) => (u.id === user.id ? userToRow(user) : userToRow(u)))
      );
      await saveWorkbook(wb);
    }
    return toPublicUser(user);
  });
}

export async function changeOwnPassword(
  userId: string,
  currentPassword: string,
  newPassword: string
): Promise<{ ok: true }> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    const users = readUsers(wb);
    const user = users.find((item) => item.id === userId && item.active === "1");
    if (!user) throw new Error("User tidak ditemukan atau sudah nonaktif");
    if (!(await verifyPassword(currentPassword, user.password))) {
      throw new Error("Password saat ini salah");
    }
    if (newPassword.length < 6) {
      throw new Error("Password baru minimal 6 karakter");
    }
    if (newPassword === currentPassword) {
      throw new Error("Password baru harus berbeda dari password saat ini");
    }

    user.password = await hashPassword(newPassword);
    writeSheet(wb, SHEETS.users, USER_HEADERS, users.map(userToRow));
    await saveWorkbook(wb);
    return { ok: true };
  });
}

export async function getUserByUsername(
  username: string
): Promise<AppUserPublic | null> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    const user = readUsers(wb).find(
      (u) => u.username.toLowerCase() === username.trim().toLowerCase()
    );
    return user ? toPublicUser(user) : null;
  });
}

export async function getUserById(userId: string): Promise<AppUserPublic | null> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    const user = readUsers(wb).find((u) => u.id === userId && u.active === "1");
    if (!user) return null;
    const techs = readRows(getSheet(wb, SHEETS.technicians)).map(mapTechnician);
    return {
      ...toPublicUser(user),
      technician_id: technicianIdForUser(user.id, techs),
    };
  });
}

export async function updateOwnProfile(
  userId: string,
  input: {
    name?: string;
    email?: string;
    phone?: string;
    photo_base64?: string;
    photo_mime?: string;
    remove_photo?: boolean;
  }
): Promise<AppUserPublic> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    const users = readUsers(wb);
    const user = users.find((item) => item.id === userId && item.active === "1");
    if (!user) throw new Error("User tidak ditemukan atau sudah nonaktif");

    if (input.name != null) {
      user.name = input.name.trim() || user.username;
    }
    if (input.email != null) {
      const email = input.email.trim();
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new Error("Format email tidak valid");
      }
      user.email = email;
    }
    if (input.phone != null) {
      user.phone = input.phone.replace(/\s+/g, " ").trim();
    }
    if (String(input.photo_base64 || "").trim()) {
      user.photo_name = await saveUserPhotoFromBase64(
        user.id,
        String(input.photo_base64),
        input.photo_mime
      );
    } else if (input.remove_photo) {
      await deleteUserPhotoFiles(user.id);
      user.photo_name = "";
    }

    writeSheet(wb, SHEETS.users, USER_HEADERS, users.map(userToRow));
    await saveWorkbook(wb);
    if (input.name != null) {
      await syncJobOwnerDisplayNames(
        user.id,
        user.name || user.username
      );
    }
    return toPublicUser(user);
  });
}

export async function createUser(input: {
  username: string;
  password: string;
  name?: string;
  email?: string;
  phone?: string;
  level?: UserLevel;
  shift_id?: string;
  active?: string;
}): Promise<AppUserPublic> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    const users = readUsers(wb);
    const username = input.username.trim();
    const password = input.password;
    const name = (input.name || "").trim() || username;
    const email = (input.email || "").trim();
    const phone = (input.phone || "").trim();
    const shift_id = String(input.shift_id || "").trim();
    if (!username || !password) {
      throw new Error("username dan password wajib diisi");
    }
    if (users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
      throw new Error("Username sudah dipakai");
    }
    const user: AppUser = {
      id: `U-${uuidv4().slice(0, 8)}`,
      username,
      password: await hashPassword(password),
      name,
      email,
      phone,
      photo_name: "",
      level: input.level && USER_LEVELS.includes(input.level)
        ? input.level
        : "teknisi",
      shift_id,
      active: input.active === "0" ? "0" : "1",
      created_at: nowIso(),
    };
    users.push(user);
    writeSheet(wb, SHEETS.users, USER_HEADERS, users.map(userToRow));
    await saveWorkbook(wb);
    return toPublicUser(user);
  });
}

export async function updateUser(
  userId: string,
  input: {
    username?: string;
    password?: string;
    name?: string;
    email?: string;
    phone?: string;
    level?: UserLevel;
    shift_id?: string;
    active?: string;
  }
): Promise<AppUserPublic> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    const users = readUsers(wb);
    const user = users.find((u) => u.id === userId);
    if (!user) throw new Error("User tidak ditemukan");

    if (input.username != null) {
      const username = input.username.trim();
      if (!username) throw new Error("username wajib diisi");
      if (
        users.some(
          (u) =>
            u.id !== userId &&
            u.username.toLowerCase() === username.toLowerCase()
        )
      ) {
        throw new Error("Username sudah dipakai");
      }
      user.username = username;
    }
    if (input.password != null && input.password !== "") {
      user.password = await hashPassword(input.password);
    }
    if (input.name != null) {
      user.name = input.name.trim() || user.username;
    }
    if (input.email != null) {
      user.email = input.email.trim();
    }
    if (input.phone != null) {
      user.phone = input.phone.trim();
    }
    if (input.shift_id != null) {
      user.shift_id = String(input.shift_id).trim();
    }
    if (input.level && USER_LEVELS.includes(input.level)) {
      if (
        user.level === "superuser" &&
        input.level !== "superuser" &&
        !users.some(
          (u) =>
            u.id !== userId &&
            u.level === "superuser" &&
            u.active === "1"
        )
      ) {
        throw new Error("Minimal satu superuser aktif harus tersisa");
      }
      user.level = input.level;
    }
    if (input.active === "0" || input.active === "1") {
      const activeUsers = users.filter((u) => u.active === "1" && u.id !== userId);
      if (input.active === "0" && activeUsers.length === 0) {
        throw new Error("Minimal satu user aktif harus tersisa");
      }
      if (
        input.active === "0" &&
        user.level === "superuser" &&
        !users.some(
          (u) =>
            u.id !== userId &&
            u.level === "superuser" &&
            u.active === "1"
        )
      ) {
        throw new Error("Minimal satu superuser aktif harus tersisa");
      }
      user.active = input.active;
    }

    writeSheet(wb, SHEETS.users, USER_HEADERS, users.map(userToRow));
    await saveWorkbook(wb);
    if (input.name != null || input.username != null) {
      await syncJobOwnerDisplayNames(
        user.id,
        user.name || user.username
      );
    }
    return toPublicUser(user);
  });
}

export async function deleteUser(userId: string): Promise<{ ok: true }> {
  return withDbLock(async () => {
    const wb = await loadWorkbook();
    const users = readUsers(wb);
    const target = users.find((u) => u.id === userId);
    if (!target) throw new Error("User tidak ditemukan");
    const remaining = users.filter((u) => u.id !== userId);
    if (remaining.filter((u) => u.active === "1").length === 0) {
      throw new Error("Tidak bisa hapus user aktif terakhir");
    }
    if (
      target.level === "superuser" &&
      remaining.filter((u) => u.level === "superuser" && u.active === "1")
        .length === 0
    ) {
      throw new Error("Tidak bisa hapus superuser aktif terakhir");
    }
    writeSheet(wb, SHEETS.users, USER_HEADERS, remaining.map(userToRow));
    await saveWorkbook(wb);
    await deleteUserPhotoFiles(target.id);
    return { ok: true };
  });
}

const USER_IMPORT_USERNAME_HEADERS = [
  "username",
  "user name",
  "user",
  "login",
  "userid",
  "user id",
] as const;
const USER_IMPORT_NAME_HEADERS = [
  "nama",
  "name",
  "nama lengkap",
  "full name",
] as const;

export type UserImportPreviewRow = {
  row: number;
  username: string;
  password: string;
  name: string;
  email: string;
  phone: string;
  level: string;
  shift_name: string;
  shift_id: string;
  active: "" | "1" | "0";
  ok: boolean;
  action: "create" | "update" | "skip";
  error?: string;
};

export type UserImportCommitRow = {
  username: string;
  password?: string;
  name: string;
  email: string;
  phone: string;
  level: UserLevel;
  shift_id?: string;
  shift_name?: string;
  active?: "" | "1" | "0";
  action: "create" | "update";
};

function parseUserImportSheet(ws: ExcelJS.Worksheet): {
  headerRow: number;
  cUsername: number;
  cPassword: number;
  cName: number;
  cEmail: number;
  cPhone: number;
  cLevel: number;
  cShift: number;
  cActive: number;
} {
  const found = findSheetHeader(
    ws,
    USER_IMPORT_USERNAME_HEADERS,
    USER_IMPORT_NAME_HEADERS
  );
  if (!found) {
    throw new Error(
      'Kolom wajib tidak ditemukan. Butuh "Username" (dan sebaiknya "Nama").'
    );
  }
  const { headerRow, headerMap } = found;
  const col = (...names: string[]) => headerCol(headerMap, ...names);
  const cUsername = col(...USER_IMPORT_USERNAME_HEADERS);
  const cPassword = col("password", "pass", "sandi", "kata sandi");
  const cName = col(...USER_IMPORT_NAME_HEADERS);
  const cEmail = col("email", "e-mail", "mail");
  const cPhone = col("phone", "telepon", "telp", "hp", "no hp", "no. hp");
  const cLevel = col("level", "role", "hak akses", "akses");
  const cShift = col("shift", "shift name", "nama shift", "kode shift");
  const cActive = col("active", "aktif", "status", "status aktif");
  if (!cUsername) {
    throw new Error('Kolom "Username" wajib ada.');
  }
  return {
    headerRow,
    cUsername,
    cPassword,
    cName,
    cEmail,
    cPhone,
    cLevel,
    cShift,
    cActive,
  };
}

function normalizeUserLevel(raw: string): UserLevel | null {
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  const aliases: Record<string, UserLevel> = {
    superuser: "superuser",
    "super user": "superuser",
    su: "superuser",
    inputer: "inputer",
    teknisi: "teknisi",
    technician: "teknisi",
    tech: "teknisi",
    foreman: "foreman",
    hrd: "hrd",
    hr: "hrd",
    spv: "spv",
    supervisor: "spv",
  };
  return aliases[s] || (USER_LEVELS.includes(s as UserLevel) ? (s as UserLevel) : null);
}

function normalizeUserActive(raw: string): "" | "1" | "0" | "invalid" {
  const s = raw.trim().toLowerCase();
  if (!s) return "";
  if (["1", "aktif", "active", "yes", "y", "true", "ya"].includes(s)) return "1";
  if (["0", "nonaktif", "inactive", "no", "n", "false", "tidak"].includes(s)) {
    return "0";
  }
  return "invalid";
}

/** Parse Excel and validate user rows without writing to DB. */
export async function previewUsersFromBuffer(
  buffer: ArrayBuffer | Buffer
): Promise<{
  rows: UserImportPreviewRow[];
  okCount: number;
  errorCount: number;
}> {
  return withDbLock(async () => {
    const src = new ExcelJS.Workbook();
    const bytes =
      buffer instanceof ArrayBuffer
        ? Buffer.from(new Uint8Array(buffer))
        : Buffer.from(buffer);
    await src.xlsx.load(bytes as unknown as ExcelJS.Buffer);
    const ws = src.worksheets[0];
    if (!ws) throw new Error("File Excel kosong / tidak ada sheet");

    const {
      headerRow,
      cUsername,
      cPassword,
      cName,
      cEmail,
      cPhone,
      cLevel,
      cShift,
      cActive,
    } = parseUserImportSheet(ws);
    const wb = await loadWorkbook();
    const users = readUsers(wb);
    const shifts = await listShifts({ includeInactive: true });
    const seenUsername = new Set<string>();
    const rows: UserImportPreviewRow[] = [];

    ws.eachRow((row, rowNumber) => {
      if (rowNumber <= headerRow) return;
      const username = cellStr(row.getCell(cUsername).value).trim();
      const password = cPassword
        ? cellStr(row.getCell(cPassword).value).trim()
        : "";
      const name = cName ? cellStr(row.getCell(cName).value).trim() : "";
      const email = cEmail ? cellStr(row.getCell(cEmail).value).trim() : "";
      const phone = cPhone ? cellStr(row.getCell(cPhone).value).trim() : "";
      const levelRaw = cLevel ? cellStr(row.getCell(cLevel).value).trim() : "";
      const shiftRaw = cShift ? cellStr(row.getCell(cShift).value).trim() : "";
      const activeRaw = cActive
        ? cellStr(row.getCell(cActive).value).trim()
        : "";
      if (!username && !name && !email && !phone && !levelRaw && !shiftRaw) {
        return;
      }

      const levelNorm = normalizeUserLevel(levelRaw);
      const activeNorm = normalizeUserActive(activeRaw);
      const shiftResolved = resolveShiftFromCatalog(shiftRaw, shifts);
      const base: UserImportPreviewRow = {
        row: rowNumber,
        username,
        password,
        name,
        email,
        phone,
        level: levelNorm || levelRaw,
        shift_name: shiftRaw,
        shift_id:
          shiftResolved && shiftResolved !== "invalid" ? shiftResolved.id : "",
        active: activeNorm === "invalid" ? "" : activeNorm,
        ok: false,
        action: "skip",
      };

      if (!username) {
        rows.push({ ...base, error: "username wajib diisi" });
        return;
      }
      const userKey = username.toLowerCase();
      if (seenUsername.has(userKey)) {
        rows.push({
          ...base,
          error: `Username duplikat di file (${username})`,
        });
        return;
      }
      if (levelRaw && !levelNorm) {
        rows.push({
          ...base,
          error: `Level tidak valid (${levelRaw}). Gunakan: ${USER_LEVELS.join(", ")}`,
        });
        return;
      }
      if (activeNorm === "invalid") {
        rows.push({
          ...base,
          error: `Status aktif tidak valid (${activeRaw}). Gunakan aktif/nonaktif atau 1/0`,
        });
        return;
      }
      if (shiftResolved === "invalid") {
        rows.push({
          ...base,
          error: `Shift tidak ditemukan di Master Shift (${shiftRaw})`,
        });
        return;
      }
      if (shiftResolved) {
        base.shift_name = shiftResolved.name;
        base.shift_id = shiftResolved.id;
      }

      const existing = users.find(
        (u) => u.username.toLowerCase() === userKey
      );
      if (existing) {
        seenUsername.add(userKey);
        rows.push({
          ...base,
          level: levelNorm || existing.level,
          name: name || existing.name,
          email: email || existing.email,
          phone: phone || existing.phone,
          active: activeNorm || (existing.active === "0" ? "0" : "1"),
          ok: true,
          action: "update",
        });
        return;
      }

      if (!password) {
        rows.push({
          ...base,
          error: "password wajib untuk user baru",
        });
        return;
      }
      if (!levelNorm) {
        rows.push({
          ...base,
          error: `Level wajib untuk user baru (${USER_LEVELS.join(", ")})`,
        });
        return;
      }

      seenUsername.add(userKey);
      rows.push({
        ...base,
        level: levelNorm,
        name: name || username,
        active: activeNorm || "1",
        ok: true,
        action: "create",
      });
    });

    return {
      rows,
      okCount: rows.filter((r) => r.ok).length,
      errorCount: rows.filter((r) => !r.ok).length,
    };
  });
}

/** Commit selected preview rows to DB. */
export async function commitUsersImport(
  rows: UserImportCommitRow[]
): Promise<{ imported: number; updated: number; skipped: string[] }> {
  return withDbLock(async () => {
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new Error("Tidak ada baris yang dipilih");
    }
    const wb = await loadWorkbook();
    const users = readUsers(wb);
    const shifts = await listShifts({ includeInactive: true });
    const skipped: string[] = [];
    let imported = 0;
    let updated = 0;

    for (const row of rows) {
      const username = String(row.username || "").trim();
      const password = String(row.password || "").trim();
      const name = String(row.name || "").trim();
      const email = String(row.email || "").trim();
      const phone = String(row.phone || "").trim();
      const levelRaw = String(row.level || "").trim();
      const level = normalizeUserLevel(levelRaw);
      const action = row.action === "update" ? "update" : "create";
      const active =
        row.active === "0" || row.active === "1" ? row.active : undefined;
      const shiftRaw = String(row.shift_name || "").trim();
      const shiftFromId = String(row.shift_id || "").trim();
      let shiftId = "";
      if (shiftFromId) {
        const known = shifts.find((s) => s.id === shiftFromId);
        if (!known) {
          skipped.push(`${username || "?"}: shift_id tidak valid`);
          continue;
        }
        shiftId = known.id;
      } else if (shiftRaw) {
        const resolved = resolveShiftFromCatalog(shiftRaw, shifts);
        if (resolved === "invalid" || !resolved) {
          skipped.push(
            `${username || "?"}: Shift tidak ditemukan (${shiftRaw})`
          );
          continue;
        }
        shiftId = resolved.id;
      }

      if (!username) {
        skipped.push("username kosong");
        continue;
      }
      if (!level) {
        skipped.push(`${username}: level tidak valid`);
        continue;
      }

      const existing = users.find(
        (u) => u.username.toLowerCase() === username.toLowerCase()
      );

      if (action === "update" || existing) {
        if (!existing) {
          skipped.push(`${username}: user tidak ditemukan untuk update`);
          continue;
        }
        try {
          if (
            existing.level === "superuser" &&
            level !== "superuser" &&
            !users.some(
              (u) =>
                u.id !== existing.id &&
                u.level === "superuser" &&
                u.active === "1"
            )
          ) {
            skipped.push(
              `${username}: minimal satu superuser aktif harus tersisa`
            );
            continue;
          }
          if (
            active === "0" &&
            existing.active === "1" &&
            !users.some(
              (u) => u.id !== existing.id && u.active === "1"
            )
          ) {
            skipped.push(`${username}: minimal satu user aktif harus tersisa`);
            continue;
          }
          if (
            active === "0" &&
            existing.level === "superuser" &&
            !users.some(
              (u) =>
                u.id !== existing.id &&
                u.level === "superuser" &&
                u.active === "1"
            )
          ) {
            skipped.push(
              `${username}: minimal satu superuser aktif harus tersisa`
            );
            continue;
          }
          existing.name = name || existing.name || existing.username;
          existing.email = email || existing.email;
          existing.phone = phone || existing.phone;
          existing.level = level;
          if (password) existing.password = await hashPassword(password);
          if (shiftId) existing.shift_id = shiftId;
          if (active) existing.active = active;
          updated += 1;
        } catch (e) {
          skipped.push(
            `${username}: ${e instanceof Error ? e.message : "validasi gagal"}`
          );
        }
        continue;
      }

      if (!password) {
        skipped.push(`${username}: password wajib untuk user baru`);
        continue;
      }
      if (
        users.some((u) => u.username.toLowerCase() === username.toLowerCase())
      ) {
        skipped.push(`${username}: username sudah dipakai`);
        continue;
      }
      users.push({
        id: `U-${uuidv4().slice(0, 8)}`,
        username,
        password: await hashPassword(password),
        name: name || username,
        email,
        phone,
        photo_name: "",
        level,
        shift_id: shiftId,
        active: active === "0" ? "0" : "1",
        created_at: nowIso(),
      });
      imported += 1;
    }

    if (imported === 0 && updated === 0) {
      throw new Error(
        skipped.length
          ? `Tidak ada baris yang berhasil disimpan. ${skipped[0]}`
          : "Tidak ada baris yang berhasil disimpan"
      );
    }
    writeSheet(wb, SHEETS.users, USER_HEADERS, users.map(userToRow));
    await saveWorkbook(wb);
    return { imported, updated, skipped: skipped.slice(0, 50) };
  });
}
