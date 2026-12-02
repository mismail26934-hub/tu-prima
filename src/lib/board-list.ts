import type mysql from "mysql2/promise";
import { getPool } from "@/db/mysql-workbook";
import { calcElapsedSec, calcProgressPct } from "@/lib/duration";
import { parseStepTechnicianIds } from "@/lib/step-technicians";
import { attachStepPhotoUrl } from "@/lib/step-photo-url";
import { attachJobPhotoUrl } from "@/lib/job-photo-url";
import { attachStepNotes, parseStepNotes } from "@/lib/step-notes";
import type {
  DashboardData,
  Job,
  JobAssignee,
  JobEvent,
  JobEventType,
  JobHandover,
  JobPartLoan,
  JobStatus,
  JobStep,
  JobWithDetails,
  PartLoanStatus,
  StepStatus,
  Technician,
  TechnicianStatus,
} from "@/lib/types";
import { normalizeJobPriority } from "@/lib/types";
import { listJobPriorities } from "@/lib/job-priorities";
import { DEFAULT_JOB_PRIORITIES } from "@/lib/types";
import { applyLiveOwnerNames } from "@/lib/job-owner-names";
import {
  EMPTY_NAV_ALERTS,
  type NavAlertItem,
  type NavAlertsPayload,
} from "@/lib/nav-alerts";
import { normalizeShiftDateTime } from "@/lib/handover-form-format";

export type JobListSection = "active" | "queue" | "done" | "cancelled";
export type JobOwnershipFilter =
  | "all"
  | "mine"
  | "delegated"
  | "mine_or_delegated";
export type JobPriorityFilter = string;

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  /** Keyset cursor for next page (archive sections). */
  nextCursor?: string | null;
}

export interface TechnicianListItem extends Technician {
  current_job_title?: string;
  /** From linked login user (`users.shift_id` → `shifts.name`). */
  shift_id?: string;
  shift_name?: string;
}

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

/** Technician row linked to a login user, or "" if none. */
export async function technicianIdByUserId(userId: string): Promise<string> {
  const id = String(userId || "").trim();
  if (!id) return "";
  const p = getPool();
  const [rows] = await p.query<mysql.RowDataPacket[]>(
    `SELECT id FROM technicians WHERE user_id = ? LIMIT 1`,
    [id]
  );
  return str(rows[0]?.id);
}

/**
 * For user level teknisi, the assigned technician id (possibly "").
 * Other levels return undefined (no assignee restriction).
 */
export async function viewerAssignedTechnicianId(): Promise<string | undefined> {
  const { auth } = await import("@/auth");
  const session = await auth();
  if (session?.user?.level !== "teknisi") return undefined;
  return technicianIdByUserId(String(session.user.id || ""));
}

function technicianAssigneeWhere(
  assignedTechnicianId: string | undefined,
  alias = "jobs"
): { sql: string; params: unknown[] } {
  if (assignedTechnicianId === undefined) return { sql: "", params: [] };
  if (!assignedTechnicianId) return { sql: "1 = 0", params: [] };
  return {
    sql: `(${alias}.technician_id = ? OR EXISTS (SELECT 1 FROM job_assignees ja WHERE ja.job_id = ${alias}.id AND ja.technician_id = ?))`,
    params: [assignedTechnicianId, assignedTechnicianId],
  };
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function mapTechnicianRow(r: mysql.RowDataPacket): Technician {
  return {
    id: str(r.id),
    name: str(r.name),
    sn: str(r.sn),
    badge_id: str(r.badge_id),
    email: str(r.email),
    status: str(r.status || "available") as TechnicianStatus,
    current_job_id: str(r.current_job_id),
    phone: str(r.phone),
    superior_user_id: str(r.superior_user_id),
    superior_user_name: str(r.superior_user_name),
    user_id: str(r.user_id),
  };
}

function mapJobRow(r: mysql.RowDataPacket): Job {
  return attachJobPhotoUrl({
    id: str(r.id),
    title: str(r.title),
    priority: normalizeJobPriority(r.priority),
    unit: str(r.unit_label),
    unit_id: str(r.unit_id),
    customer: str(r.customer_label),
    customer_id: str(r.customer_id),
    smu: num(r.smu),
    arrived_at: str(r.arrived_at),
    promise_at: str(r.promise_at),
    est_revision_at: str(r.est_revision_at),
    release_at: str(r.release_at),
    description: str(r.description),
    status: str(r.status || "queued") as JobStatus,
    technician_id: str(r.technician_id),
    template_id: str(r.template_id),
    created_at: str(r.created_at),
    started_at: str(r.started_at),
    completed_at: str(r.completed_at),
    paused_at: str(r.paused_at),
    total_paused_sec: num(r.total_paused_sec),
    estimated_minutes: num(r.estimated_minutes),
    photo_name: str(r.photo_name),
    photos: str(r.photos),
    assigned_by_user_id: str(r.assigned_by_user_id),
    assigned_by_user_name: str(r.assigned_by_user_name),
    assigned_by_user_level: str(r.assigned_by_user_level),
    delegated_to_user_id: str(r.delegated_to_user_id),
    delegated_to_user_name: str(r.delegated_to_user_name),
    delegated_at: str(r.delegated_at),
    delegated_by_user_id: str(r.delegated_by_user_id),
  });
}

function mapStepRow(r: mysql.RowDataPacket): JobStep {
  const id = str(r.id);
  return attachStepNotes(
    attachStepPhotoUrl({
    id,
    job_id: str(r.job_id),
    name: str(r.name),
    order: num(r.step_order),
    status: str(r.status || "pending") as StepStatus,
    started_at: str(r.started_at),
    completed_at: str(r.completed_at),
    duration_sec: num(r.duration_sec),
    std_minutes: num(r.std_minutes),
    technician_ids: parseStepTechnicianIds(r.technician_ids),
    note: str(r.note),
    notes: parseStepNotes(r.notes, {
      stepId: id,
      note: str(r.note),
      user_id: str(r.note_updated_by_user_id),
      user_name: str(r.note_updated_by_name),
      at: str(r.note_updated_at),
    }),
    photo_name: str(r.photo_name),
    photos: str(r.photos),
    note_updated_by_user_id: str(r.note_updated_by_user_id),
    note_updated_by_name: str(r.note_updated_by_name),
    note_updated_at: str(r.note_updated_at),
    photo_updated_by_user_id: str(r.photo_updated_by_user_id),
    photo_updated_by_name: str(r.photo_updated_by_name),
    photo_updated_at: str(r.photo_updated_at),
    })
  ) as JobStep;
}

function mapEventRow(r: mysql.RowDataPacket): JobEvent {
  return {
    id: str(r.id),
    job_id: str(r.job_id),
    type: str(r.type || "created") as JobEventType,
    note: str(r.note),
    created_at: str(r.created_at),
    user_id: str(r.user_id),
    user_name: str(r.user_name),
    user_level: str(r.user_level),
  };
}

function mapAssigneeRow(r: mysql.RowDataPacket): JobAssignee {
  return {
    id: str(r.id),
    job_id: str(r.job_id),
    technician_id: str(r.technician_id),
    assigned_at: str(r.assigned_at),
    is_lead: num(r.is_lead) ? "1" : "0",
  };
}

function parsePlanTechnicianIdsLocal(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((v) => String(v || "").trim()).filter(Boolean);
  }
  const rawPlan = str(raw);
  if (!rawPlan) return [];
  try {
    const parsed = JSON.parse(rawPlan) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.map((v) => String(v || "").trim()).filter(Boolean);
    }
  } catch {
    /* fall through */
  }
  return rawPlan
    .split(/[,;\s]+/)
    .map((v) => v.trim())
    .filter(Boolean);
}

function mapHandoverRow(r: mysql.RowDataPacket): JobHandover {
  return {
    id: str(r.id),
    job_id: str(r.job_id),
    order: num(r.handover_order),
    title: str(r.title),
    shift_date: normalizeShiftDateTime(r.shift_date) || str(r.shift_date).slice(0, 16),
    from_name: str(r.from_name),
    from_user_id: str(r.from_user_id),
    from_shift_name: str(r.from_shift_name),
    to_name: str(r.to_name),
    to_user_id: str(r.to_user_id),
    to_shift_name: str(r.to_shift_name),
    done: num(r.done) ? "1" : "0",
    note: str(r.note),
    progress_text: str(r.progress_text),
    handover_text: str(r.handover_text),
    plan_technician_ids: parsePlanTechnicianIdsLocal(r.plan_technician_ids),
    next_crew_technician_ids: parsePlanTechnicianIdsLocal(
      r.next_crew_technician_ids
    ),
    now_crew_technician_ids: parsePlanTechnicianIdsLocal(
      r.now_crew_technician_ids
    ),
    prev_mp_technician_ids: parsePlanTechnicianIdsLocal(
      r.prev_mp_technician_ids
    ),
    header_shift_code: str(r.header_shift_code),
    header_next_shift_code: str(r.header_next_shift_code),
    header_period: str(r.header_period),
    user_id: str(r.user_id),
    user_name: str(r.user_name),
    updated_at: str(r.updated_at),
  };
}

function mapPartLoanRow(r: mysql.RowDataPacket): JobPartLoan {
  const raw = str(r.status || "open").toLowerCase();
  const status: PartLoanStatus = raw === "closed" ? "closed" : "open";
  return {
    id: str(r.id),
    job_id: str(r.job_id),
    order: num(r.loan_order),
    part_name: str(r.part_name),
    status,
    note: str(r.note),
    user_id: str(r.user_id),
    user_name: str(r.user_name),
    updated_at: str(r.updated_at),
  };
}

function sectionScope(section: JobListSection): {
  jobScope: "active" | "completed" | "cancelled";
  statuses: string[] | null;
  fromArchive: boolean;
} {
  switch (section) {
    case "active":
      return {
        jobScope: "active",
        statuses: ["in_progress", "paused", "assigned"],
        fromArchive: false,
      };
    case "queue":
      return {
        jobScope: "active",
        statuses: ["queued"],
        fromArchive: false,
      };
    case "done":
      return { jobScope: "completed", statuses: null, fromArchive: true };
    case "cancelled":
      return { jobScope: "cancelled", statuses: null, fromArchive: true };
  }
}

function buildJobWhere(
  section: JobListSection,
  q: string,
  ownership: JobOwnershipFilter,
  userId: string,
  priority: JobPriorityFilter = "",
  jobId = "",
  assignedTechnicianId?: string
): { sql: string; params: unknown[] } {
  const { jobScope, statuses } = sectionScope(section);
  const parts = ["job_scope = ?"];
  const params: unknown[] = [jobScope];

  if (statuses?.length) {
    parts.push(`status IN (${statuses.map(() => "?").join(",")})`);
    params.push(...statuses);
  }

  const assignee = technicianAssigneeWhere(assignedTechnicianId);
  if (assignee.sql) {
    parts.push(assignee.sql);
    params.push(...assignee.params);
  }

  const exactId = jobId.trim();
  if (exactId) {
    parts.push("id = ?");
    params.push(exactId);
    return { sql: parts.join(" AND "), params };
  }

  const term = q.trim().toLowerCase();
  if (term) {
    parts.push(
      "(LOWER(id) LIKE ? OR LOWER(title) LIKE ? OR LOWER(unit_label) LIKE ? OR LOWER(description) LIKE ? OR LOWER(status) LIKE ? OR LOWER(priority) LIKE ?)"
    );
    const like = `%${term}%`;
    params.push(like, like, like, like, like, like);
  }

  if ((section === "active" || section === "queue") && priority) {
    parts.push("priority = ?");
    params.push(priority);
  }

  if (ownership === "mine" && userId) {
    parts.push("assigned_by_user_id = ?");
    params.push(userId);
  } else if (ownership === "delegated" && userId) {
    parts.push("delegated_to_user_id = ?");
    params.push(userId);
  } else if (ownership === "mine_or_delegated" && userId) {
    parts.push("(assigned_by_user_id = ? OR delegated_to_user_id = ?)");
    params.push(userId, userId);
  }

  return { sql: parts.join(" AND "), params };
}

const ARCHIVE_SECTIONS = new Set<JobListSection>(["done", "cancelled"]);

function encodeJobCursor(createdAt: string, id: string): string {
  return Buffer.from(`${createdAt}\0${id}`, "utf8").toString("base64url");
}

function decodeJobCursor(raw: string): { createdAt: string; id: string } | null {
  try {
    const decoded = Buffer.from(raw, "base64url").toString("utf8");
    const sep = decoded.indexOf("\0");
    if (sep <= 0) return null;
    const createdAt = decoded.slice(0, sep);
    const id = decoded.slice(sep + 1);
    if (!createdAt || !id) return null;
    return { createdAt, id };
  } catch {
    return null;
  }
}

async function loadTechniciansByIds(ids: string[]): Promise<Technician[]> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return [];
  const ph = unique.map(() => "?").join(",");
  const p = getPool();
  const [rows] = await p.query<mysql.RowDataPacket[]>(
    `SELECT id, name, sn, badge_id, email, status, current_job_id, phone, superior_user_id, superior_user_name, user_id FROM technicians WHERE id IN (${ph})`,
    unique
  );
  return rows.map(mapTechnicianRow);
}

async function enrichJobsBatch(
  jobs: Job[],
  fromArchive: boolean,
  opts?: { includeEvents?: boolean }
): Promise<JobWithDetails[]> {
  if (!jobs.length) return [];
  const includeEvents = opts?.includeEvents === true;
  await applyLiveOwnerNames(jobs);

  const jobIds = jobs.map((j) => j.id).filter(Boolean);
  const ph = jobIds.map(() => "?").join(",");
  const p = getPool();

  const childQueries: Promise<unknown>[] = [
    p.query<mysql.RowDataPacket[]>(
      `SELECT * FROM job_steps WHERE job_id IN (${ph}) ORDER BY job_id, step_order`,
      jobIds
    ),
    p.query<mysql.RowDataPacket[]>(
      `SELECT * FROM job_assignees WHERE job_id IN (${ph}) ORDER BY job_id, assigned_at`,
      jobIds
    ),
    p.query<mysql.RowDataPacket[]>(
      `SELECT * FROM job_handovers WHERE job_id IN (${ph}) ORDER BY job_id, handover_order`,
      jobIds
    ),
    p.query<mysql.RowDataPacket[]>(
      `SELECT * FROM job_part_loans WHERE job_id IN (${ph}) ORDER BY job_id, loan_order`,
      jobIds
    ),
  ];
  if (includeEvents) {
    childQueries.push(
      p.query<mysql.RowDataPacket[]>(
        `SELECT * FROM job_events WHERE job_id IN (${ph}) ORDER BY job_id, created_at`,
        jobIds
      )
    );
  }

  const results = await Promise.all(childQueries);
  const [steps] = results[0] as [mysql.RowDataPacket[]];
  const [assignees] = results[1] as [mysql.RowDataPacket[]];
  const [handovers] = results[2] as [mysql.RowDataPacket[]];
  const [partLoans] = results[3] as [mysql.RowDataPacket[]];
  const events = includeEvents
    ? ((results[4] as [mysql.RowDataPacket[]])[0] as mysql.RowDataPacket[])
    : [];

  const techIdSet = new Set<string>();
  for (const job of jobs) {
    if (job.technician_id) techIdSet.add(job.technician_id);
  }
  for (const row of assignees) {
    const id = str(row.technician_id);
    if (id) techIdSet.add(id);
  }
  for (const row of steps) {
    for (const id of parseStepTechnicianIds(row.technician_ids)) {
      techIdSet.add(id);
    }
  }
  // Plan M/P on handovers — needed to resolve names in Master Handover / forms
  for (const row of handovers) {
    for (const id of parsePlanTechnicianIdsLocal(row.plan_technician_ids)) {
      techIdSet.add(id);
    }
  }
  const techs = await loadTechniciansByIds([...techIdSet]);
  const techById = new Map(techs.map((t) => [t.id, t]));

  const stepsByJob = new Map<string, JobStep[]>();
  for (const row of steps) {
    const step = mapStepRow(row);
    const list = stepsByJob.get(step.job_id) || [];
    list.push(step);
    stepsByJob.set(step.job_id, list);
  }

  const eventsByJob = new Map<string, JobEvent[]>();
  if (includeEvents) {
    for (const row of events) {
      const ev = mapEventRow(row);
      const list = eventsByJob.get(ev.job_id) || [];
      list.push(ev);
      eventsByJob.set(ev.job_id, list);
    }
  }

  const assigneesByJob = new Map<string, JobAssignee[]>();
  for (const row of assignees) {
    const a = mapAssigneeRow(row);
    const list = assigneesByJob.get(a.job_id) || [];
    list.push(a);
    assigneesByJob.set(a.job_id, list);
  }

  const handoversByJob = new Map<string, JobHandover[]>();
  for (const row of handovers) {
    const h = mapHandoverRow(row);
    const list = handoversByJob.get(h.job_id) || [];
    list.push(h);
    handoversByJob.set(h.job_id, list);
  }

  const partLoansByJob = new Map<string, JobPartLoan[]>();
  for (const row of partLoans) {
    const pl = mapPartLoanRow(row);
    const list = partLoansByJob.get(pl.job_id) || [];
    list.push(pl);
    partLoansByJob.set(pl.job_id, list);
  }

  return jobs.map((job) => {
    let jobAssignees = assigneesByJob.get(job.id) || [];
    if (jobAssignees.length === 0 && job.technician_id) {
      jobAssignees = [
        {
          id: "",
          job_id: job.id,
          technician_id: job.technician_id,
          assigned_at: job.created_at,
          is_lead: "1",
        },
      ];
    }
    const technicians = jobAssignees
      .map((a) => techById.get(a.technician_id))
      .filter((t): t is Technician => Boolean(t));
    const technician =
      technicians.find((t) => t.id === job.technician_id) ||
      technicians[0] ||
      null;
    const jobSteps = (stepsByJob.get(job.id) || []).slice().sort((a, b) => a.order - b.order);
    const current_steps = jobSteps.filter((s) => s.status === "in_progress");
    const jobHandovers = handoversByJob.get(job.id) || [];
    const indexIds = new Set<string>();
    for (const t of technicians) indexIds.add(t.id);
    if (job.technician_id) indexIds.add(job.technician_id);
    for (const s of jobSteps) {
      for (const id of parseStepTechnicianIds(s.technician_ids)) {
        indexIds.add(id);
      }
    }
    for (const h of jobHandovers) {
      for (const id of h.plan_technician_ids || []) {
        if (id) indexIds.add(id);
      }
    }
    const technician_index = [...indexIds]
      .map((id) => techById.get(id))
      .filter((t): t is Technician => Boolean(t));
    return {
      ...job,
      technician,
      technicians,
      technician_index,
      steps: jobSteps,
      events: eventsByJob.get(job.id) || [],
      handovers: jobHandovers,
      part_loans: partLoansByJob.get(job.id) || [],
      elapsed_sec: calcElapsedSec(job),
      progress_pct: calcProgressPct(jobSteps),
      current_step: current_steps[0] || null,
      current_steps,
      from_archive: fromArchive,
    };
  });
}

export async function listJobsPaginated(input: {
  section: JobListSection;
  page: number;
  limit: number;
  q?: string;
  ownership?: JobOwnershipFilter;
  priority?: JobPriorityFilter;
  userId?: string;
  cursor?: string | null;
  jobId?: string;
}): Promise<PaginatedResult<JobWithDetails>> {
  const page = Math.max(1, Math.floor(input.page || 1));
  const limit = Math.min(100, Math.max(1, Math.floor(input.limit || 10)));
  const q = input.q || "";
  const assignedTechnicianId = await viewerAssignedTechnicianId();
  const ownership =
    assignedTechnicianId !== undefined
      ? "all"
      : input.ownership || "all";
  const priority = normalizeJobPriority(input.priority);
  const userId = input.userId || "";
  const { fromArchive } = sectionScope(input.section);
  const { sql, params } = buildJobWhere(
    input.section,
    q,
    ownership,
    userId,
    priority,
    input.jobId || "",
    assignedTechnicianId
  );
  const p = getPool();
  const useKeyset = ARCHIVE_SECTIONS.has(input.section);
  const decodedCursor =
    useKeyset && input.cursor ? decodeJobCursor(input.cursor) : null;

  const [countRows] = await p.query<mysql.RowDataPacket[]>(
    `SELECT COUNT(*) AS cnt FROM jobs WHERE ${sql}`,
    params
  );
  const total = num(countRows[0]?.cnt);
  const totalPages = Math.max(1, Math.ceil(total / limit));

  let jobRows: mysql.RowDataPacket[];
  if (useKeyset) {
    const keysetParts = [...params];
    let keysetSql = sql;
    if (decodedCursor) {
      keysetSql += " AND (created_at < ? OR (created_at = ? AND id < ?))";
      keysetParts.push(
        decodedCursor.createdAt,
        decodedCursor.createdAt,
        decodedCursor.id
      );
    }
    const [rows] = await p.query<mysql.RowDataPacket[]>(
      `SELECT * FROM jobs WHERE ${keysetSql} ORDER BY created_at DESC, id DESC LIMIT ?`,
      [...keysetParts, limit]
    );
    jobRows = rows;
  } else {
    const offset = (page - 1) * limit;
    const [rows] = await p.query<mysql.RowDataPacket[]>(
      `SELECT * FROM jobs WHERE ${sql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );
    jobRows = rows;
  }

  const jobs = jobRows.map(mapJobRow);
  const items = await enrichJobsBatch(jobs, fromArchive);
  const last = jobs[jobs.length - 1];
  const nextCursor =
    useKeyset && jobs.length === limit && last
      ? encodeJobCursor(last.created_at, last.id)
      : null;

  return {
    items,
    total,
    page,
    limit,
    totalPages,
    nextCursor,
  };
}

function listSectionFromJob(scope: string, status: string): JobListSection | null {
  if (scope === "completed") return "done";
  if (scope === "cancelled") return "cancelled";
  if (scope === "active") {
    return status === "queued" ? "queue" : "active";
  }
  return null;
}

export type JobLookupResult = {
  job: JobWithDetails;
  section: JobListSection;
};

export async function getJobById(id: string): Promise<JobLookupResult | null> {
  const jobId = String(id || "").trim();
  if (!jobId) return null;
  const assignedTechnicianId = await viewerAssignedTechnicianId();
  const assignee = technicianAssigneeWhere(assignedTechnicianId);
  const p = getPool();
  const [rows] = await p.query<mysql.RowDataPacket[]>(
    `SELECT * FROM jobs WHERE id = ? AND job_scope <> 'deleted'${
      assignee.sql ? ` AND ${assignee.sql}` : ""
    } LIMIT 1`,
    [jobId, ...assignee.params]
  );
  const row = rows[0];
  if (!row) return null;
  const section = listSectionFromJob(str(row.job_scope), str(row.status));
  if (!section) return null;
  const fromArchive = section === "done" || section === "cancelled";
  const [job] = await enrichJobsBatch([mapJobRow(row)], fromArchive, {
    includeEvents: true,
  });
  if (!job) return null;
  return { job, section };
}

export async function listJobsForExport(
  statuses: JobStatus[]
): Promise<JobWithDetails[]> {
  const unique = [...new Set(statuses.filter(Boolean))];
  if (!unique.length) return [];
  const assignedTechnicianId = await viewerAssignedTechnicianId();
  const assignee = technicianAssigneeWhere(assignedTechnicianId);
  const p = getPool();
  const ph = unique.map(() => "?").join(",");
  const [rows] = await p.query<mysql.RowDataPacket[]>(
    `SELECT * FROM jobs
     WHERE job_scope = 'active' AND status IN (${ph})${
       assignee.sql ? ` AND ${assignee.sql}` : ""
     }
     ORDER BY created_at ASC, id ASC`,
    [...unique, ...assignee.params]
  );
  return enrichJobsBatch(rows.map(mapJobRow), false);
}

export async function listTechniciansPaginated(input: {
  status?: "all" | TechnicianStatus;
  page: number;
  limit: number;
  q?: string;
}): Promise<PaginatedResult<TechnicianListItem>> {
  const page = Math.max(1, Math.floor(input.page || 1));
  const limit = Math.min(500, Math.max(1, Math.floor(input.limit || 10)));
  const offset = (page - 1) * limit;
  const q = (input.q || "").trim().toLowerCase();
  const status = input.status || "all";

  const parts: string[] = [];
  const params: unknown[] = [];

  if (status !== "all") {
    parts.push("t.status = ?");
    params.push(status);
  }
  if (q) {
    parts.push(
      "(LOWER(t.name) LIKE ? OR LOWER(t.sn) LIKE ? OR LOWER(t.badge_id) LIKE ? OR LOWER(t.email) LIKE ? OR LOWER(t.phone) LIKE ? OR LOWER(t.superior_user_name) LIKE ? OR LOWER(COALESCE(s.name, '')) LIKE ?)"
    );
    const like = `%${q}%`;
    params.push(like, like, like, like, like, like, like);
  }

  const joins = `LEFT JOIN users u ON u.id = t.user_id
     LEFT JOIN shifts s ON s.id = u.shift_id`;
  const where = parts.length ? `WHERE ${parts.join(" AND ")}` : "";
  const p = getPool();

  const [countRows] = await p.query<mysql.RowDataPacket[]>(
    `SELECT COUNT(*) AS cnt FROM technicians t ${joins} ${where}`,
    params
  );
  const total = num(countRows[0]?.cnt);

  const [rows] = await p.query<mysql.RowDataPacket[]>(
    `SELECT t.id, t.name, t.sn, t.badge_id, t.email, t.status, t.current_job_id, t.phone, t.superior_user_id, t.superior_user_name, t.user_id, j.title AS current_job_title, u.shift_id AS shift_id, s.name AS shift_name
     FROM technicians t
     LEFT JOIN jobs j ON j.id = t.current_job_id AND j.job_scope = 'active'
     ${joins}
     ${where}
     ORDER BY t.name
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  const items: TechnicianListItem[] = rows.map((r) => ({
    ...mapTechnicianRow(r),
    current_job_title: str(r.current_job_title) || undefined,
    shift_id: str(r.shift_id) || undefined,
    shift_name: str(r.shift_name) || undefined,
  }));
  const totalPages = Math.max(1, Math.ceil(total / limit));

  return { items, total, page, limit, totalPages };
}

export async function fetchDashboardSummary(): Promise<DashboardData["summary"]> {
  const p = getPool();
  const today = new Date().toISOString().slice(0, 10);
  const assignedTechnicianId = await viewerAssignedTechnicianId();
  const assignee = technicianAssigneeWhere(assignedTechnicianId);
  const jobAnd = assignee.sql ? ` AND ${assignee.sql}` : "";
  const jobParams = assignee.params;

  const [[techRows], [activeRow], [queueRow], [completedRow], [cancelledRow], [doneTodayRows]] =
    await Promise.all([
      p.query<mysql.RowDataPacket[]>(
        `SELECT status, COUNT(*) AS cnt FROM technicians GROUP BY status`
      ),
      p.query<mysql.RowDataPacket[]>(
        `SELECT COUNT(*) AS cnt FROM jobs WHERE job_scope = 'active' AND status IN ('in_progress','paused','assigned')${jobAnd}`,
        jobParams
      ),
      p.query<mysql.RowDataPacket[]>(
        `SELECT COUNT(*) AS cnt FROM jobs WHERE job_scope = 'active' AND status = 'queued'${jobAnd}`,
        jobParams
      ),
      p.query<mysql.RowDataPacket[]>(
        `SELECT COUNT(*) AS cnt FROM jobs WHERE job_scope = 'completed'${jobAnd}`,
        jobParams
      ),
      p.query<mysql.RowDataPacket[]>(
        `SELECT COUNT(*) AS cnt FROM jobs WHERE job_scope = 'cancelled'${jobAnd}`,
        jobParams
      ),
      p.query<mysql.RowDataPacket[]>(
        `SELECT total_paused_sec, started_at, completed_at, paused_at, status
         FROM jobs
         WHERE job_scope = 'completed' AND completed_at LIKE ?${jobAnd}`,
        [`${today}%`, ...jobParams]
      ),
    ]);

  let available = 0;
  let busy = 0;
  let offline = 0;
  for (const row of techRows) {
    const st = str(row.status);
    const cnt = num(row.cnt);
    if (st === "available") available = cnt;
    else if (st === "busy") busy = cnt;
    else if (st === "offline") offline = cnt;
  }

  const doneTodayJobs = doneTodayRows.map(mapJobRow);
  const avg =
    doneTodayJobs.length === 0
      ? 0
      : Math.round(
          doneTodayJobs.reduce((sum, j) => sum + calcElapsedSec(j), 0) /
            doneTodayJobs.length
        );

  return {
    available,
    busy,
    offline,
    active_jobs: num(activeRow[0]?.cnt),
    queued_jobs: num(queueRow[0]?.cnt),
    done_today: doneTodayJobs.length,
    completed_jobs: num(completedRow[0]?.cnt),
    cancelled_jobs: num(cancelledRow[0]?.cnt),
    avg_duration_sec: avg,
  };
}

const ALERT_LIST_LIMIT = 8;
const OPEN_JOB_STATUSES = ["in_progress", "paused", "assigned"] as const;
const URGENT_JOB_STATUSES = [
  "in_progress",
  "paused",
  "assigned",
  "queued",
] as const;

async function viewerAlertJobScope(): Promise<{
  allowed: boolean;
  sql: string;
  params: unknown[];
  aliasSql: (alias: string) => { sql: string; params: unknown[] };
  /** Open handovers visible to viewer (owned jobs + directed to them). */
  handoverWhere: (jobAlias: string) => { sql: string; params: unknown[] };
}> {
  const { auth } = await import("@/auth");
  const session = await auth();
  const level = session?.user?.level;
  const userId = String(session?.user?.id || "").trim();
  const userName = String(session?.user?.name || "").trim();
  const userLogin = String(session?.user?.email || "").trim(); // username stored as email
  const nameNeedles = Array.from(
    new Set(
      [userName, userLogin]
        .map((s) => s.toLowerCase())
        .filter(Boolean)
    )
  );

  const emptyHandover = () => ({ sql: "1=0", params: [] as unknown[] });

  if (level !== "teknisi" && level !== "foreman") {
    return {
      allowed: false,
      sql: "",
      params: [],
      aliasSql: () => ({ sql: "", params: [] }),
      handoverWhere: emptyHandover,
    };
  }

  if (level === "teknisi") {
    const techId = await technicianIdByUserId(userId);
    const scoped = technicianAssigneeWhere(techId || "", "jobs");
    return {
      allowed: true,
      sql: scoped.sql,
      params: scoped.params,
      aliasSql: (alias: string) => technicianAssigneeWhere(techId || "", alias),
      // Teknisi: handovers on jobs they are assigned to, or directed to them
      handoverWhere: (jobAlias: string) => {
        const jobScoped = technicianAssigneeWhere(techId || "", jobAlias);
        const directed: string[] = [];
        const params: unknown[] = [...jobScoped.params];
        if (userId) {
          directed.push("h.to_user_id = ?");
          params.push(userId);
        }
        for (const needle of nameNeedles) {
          directed.push("LOWER(TRIM(h.to_name)) = ?");
          params.push(needle);
        }
        if (!directed.length) {
          return { sql: jobScoped.sql, params: jobScoped.params };
        }
        return {
          sql: `((${jobScoped.sql}) OR ${directed.join(" OR ")})`,
          params,
        };
      },
    };
  }

  // Foreman: jobs they control, plus handovers directed to them (even on others' jobs)
  return {
    allowed: true,
    sql: "(jobs.assigned_by_user_id = ? OR jobs.delegated_to_user_id = ?)",
    params: [userId, userId],
    aliasSql: (alias: string) => ({
      sql: `(${alias}.assigned_by_user_id = ? OR ${alias}.delegated_to_user_id = ?)`,
      params: [userId, userId],
    }),
    handoverWhere: (jobAlias: string) => {
      const owned = `(${jobAlias}.assigned_by_user_id = ? OR ${jobAlias}.delegated_to_user_id = ?)`;
      const params: unknown[] = [userId, userId];
      const directed: string[] = [];
      if (userId) {
        directed.push("h.to_user_id = ?");
        params.push(userId);
      }
      for (const needle of nameNeedles) {
        directed.push("LOWER(TRIM(h.to_name)) = ?");
        params.push(needle);
      }
      if (!directed.length) {
        return { sql: owned, params: [userId, userId] };
      }
      return {
        sql: `(${owned} OR ${directed.join(" OR ")})`,
        params,
      };
    },
  };
}

function alertStatusLabel(status: string): string {
  switch (String(status || "").trim()) {
    case "in_progress":
      return "In progress";
    case "paused":
      return "Paused";
    case "assigned":
      return "Assigned";
    case "queued":
      return "Queued";
    default:
      return status || "—";
  }
}

function mapAlertJob(
  row: mysql.RowDataPacket,
  kind: NavAlertItem["kind"],
  subtitle: string
): NavAlertItem {
  const customer = str(row.customer);
  const status = alertStatusLabel(str(row.status));
  const priority = str(row.priority).toUpperCase();
  return {
    kind,
    jobId: str(row.id || row.job_id),
    title: str(row.title || row.job_title),
    unit: str(row.unit_label || row.unit),
    subtitle,
    status: status !== "—" ? status : undefined,
    priority: priority || undefined,
    meta: customer || undefined,
  };
}

export async function fetchNavAlerts(): Promise<NavAlertsPayload> {
  const scope = await viewerAlertJobScope();
  if (!scope.allowed) return EMPTY_NAV_ALERTS;

  const p = getPool();
  const openPh = OPEN_JOB_STATUSES.map(() => "?").join(",");
  const urgentPh = URGENT_JOB_STATUSES.map(() => "?").join(",");
  const jScope = scope.aliasSql("j");
  const hScope = scope.handoverWhere("j");
  const jobsScopeSql = scope.sql ? ` AND ${scope.sql}` : "";
  const handoverScopeSql = hScope.sql ? ` AND ${hScope.sql}` : "";

  const [
    [handoverCountRows],
    [handoverRows],
    [openCountRows],
    [openRows],
    priorityQuery,
  ] = await Promise.all([
    p.query<mysql.RowDataPacket[]>(
      `SELECT COUNT(*) AS cnt
       FROM job_handovers h
       INNER JOIN jobs j ON j.id = h.job_id
       WHERE h.done = 0 AND j.job_scope = 'active'${handoverScopeSql}`,
      hScope.params
    ),
    p.query<mysql.RowDataPacket[]>(
      `SELECT h.id, h.job_id, h.title, h.from_name, h.to_name, h.shift_date,
              j.title AS job_title, j.unit_label, j.customer_label AS customer,
              j.status, j.priority
       FROM job_handovers h
       INNER JOIN jobs j ON j.id = h.job_id
       WHERE h.done = 0 AND j.job_scope = 'active'${handoverScopeSql}
       ORDER BY h.updated_at DESC, h.handover_order DESC
       LIMIT ?`,
      [...hScope.params, ALERT_LIST_LIMIT]
    ),
    p.query<mysql.RowDataPacket[]>(
      `SELECT COUNT(*) AS cnt
       FROM jobs
       WHERE job_scope = 'active' AND status IN (${openPh})${jobsScopeSql}`,
      [...OPEN_JOB_STATUSES, ...scope.params]
    ),
    p.query<mysql.RowDataPacket[]>(
      `SELECT id, title, unit_label, status, priority, customer_label AS customer
       FROM jobs
       WHERE job_scope = 'active' AND status IN (${openPh})${jobsScopeSql}
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
      [...OPEN_JOB_STATUSES, ...scope.params, ALERT_LIST_LIMIT]
    ),
    (async () => {
      let catalog = DEFAULT_JOB_PRIORITIES;
      try {
        const rows = await listJobPriorities();
        if (rows.length) catalog = rows;
      } catch {
        /* keep seed codes */
      }
      const codes = catalog.map((row) => row.code).filter(Boolean);
      if (!codes.length) {
        return {
          catalog,
          countRows: [] as mysql.RowDataPacket[],
          jobRows: [] as mysql.RowDataPacket[],
        };
      }
      const priPh = codes.map(() => "?").join(",");
      const [[countRows], [jobRows]] = await Promise.all([
        p.query<mysql.RowDataPacket[]>(
          `SELECT UPPER(priority) AS pri, COUNT(*) AS cnt
           FROM jobs
           WHERE job_scope = 'active'
             AND status IN (${urgentPh})
             AND UPPER(priority) IN (${priPh})${jobsScopeSql}
           GROUP BY UPPER(priority)`,
          [...URGENT_JOB_STATUSES, ...codes, ...scope.params]
        ),
        p.query<mysql.RowDataPacket[]>(
          `SELECT id, title, unit_label, status, priority, customer_label AS customer
           FROM jobs
           WHERE job_scope = 'active'
             AND status IN (${urgentPh})
             AND UPPER(priority) IN (${priPh})${jobsScopeSql}
           ORDER BY created_at DESC, id DESC`,
          [...URGENT_JOB_STATUSES, ...codes, ...scope.params]
        ),
      ]);
      return { catalog, countRows, jobRows };
    })(),
  ]);

  const { catalog, countRows: priorityCountRows, jobRows: priorityRows } =
    priorityQuery;
  const priorityCount: Record<string, number> = {};
  for (const row of catalog) priorityCount[row.code] = 0;
  for (const row of priorityCountRows) {
    const pri = str(row.pri).toUpperCase();
    if (pri in priorityCount) priorityCount[pri] = num(row.cnt);
  }
  const pickPriority = (pri: string, kind: NavAlertItem["kind"]) =>
    priorityRows
      .filter((row) => str(row.priority).toUpperCase() === pri)
      .slice(0, ALERT_LIST_LIMIT)
      .map((row) =>
        mapAlertJob(row, kind, alertStatusLabel(str(row.status)))
      );

  const priorityGroups = catalog.map((row) => ({
    code: row.code,
    name: row.name || row.code,
    count: priorityCount[row.code] || 0,
    items: pickPriority(row.code, "priority"),
  }));

  return {
    openHandovers: num(handoverCountRows[0]?.cnt),
    openJobs: num(openCountRows[0]?.cnt),
    urgentJobs: priorityCount.URGENT || 0,
    p1Jobs: priorityCount.P1 || 0,
    p2Jobs: priorityCount.P2 || 0,
    p3Jobs: priorityCount.P3 || 0,
    priorityGroups,
    items: {
      handover: handoverRows.map((row) => {
        const fromName = str(row.from_name);
        const toName = str(row.to_name);
        const note = str(row.title);
        const route = [fromName, toName].filter(Boolean).join(" → ");
        const subtitle = [note, route && !note.includes("→") ? route : null]
          .filter(Boolean)
          .join(note && route ? " · " : "")
          || (toName ? `→ ${toName}` : "Open handover");
        const customer = str(row.customer);
        const shift = str(row.shift_date);
        return {
          kind: "handover" as const,
          jobId: str(row.job_id),
          title: str(row.job_title),
          unit: str(row.unit_label),
          subtitle,
          status: alertStatusLabel(str(row.status)),
          priority: str(row.priority).toUpperCase() || undefined,
          meta: [customer, shift ? `Shift ${shift}` : ""]
            .filter(Boolean)
            .join(" · ") || undefined,
        };
      }),
      openJob: openRows.map((row) => mapAlertJob(row, "open_job", "")),
      urgent: pickPriority("URGENT", "urgent"),
      p1: pickPriority("P1", "p1"),
      p2: pickPriority("P2", "p2"),
      p3: pickPriority("P3", "p3"),
    },
  };
}
