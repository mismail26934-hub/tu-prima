import { NextResponse } from "next/server";
import { deleteJobHandover, updateJobHandover } from "@/lib/excel";
import {
  getCurrentActor,
  requireHandoverWritePermission,
  requireJobNotesWritePermission,
} from "@/lib/access";

export const dynamic = "force-dynamic";

export async function PATCH(
  req: Request,
  ctx: { params: Promise<{ id: string; handoverId: string }> }
) {
  const denied = await requireJobNotesWritePermission();
  if (denied) return denied;
  try {
    const { handoverId } = await ctx.params;
    const body = await req.json();
    const actor = await getCurrentActor();
    const plan_technician_ids = Array.isArray(body.plan_technician_ids)
      ? body.plan_technician_ids.map(String).filter(Boolean)
      : undefined;
    const next_crew_technician_ids = Array.isArray(
      body.next_crew_technician_ids
    )
      ? body.next_crew_technician_ids.map(String).filter(Boolean)
      : undefined;
    const now_crew_technician_ids = Array.isArray(body.now_crew_technician_ids)
      ? body.now_crew_technician_ids.map(String).filter(Boolean)
      : undefined;
    const prev_mp_technician_ids = Array.isArray(body.prev_mp_technician_ids)
      ? body.prev_mp_technician_ids.map(String).filter(Boolean)
      : undefined;
    const row = await updateJobHandover(handoverId, {
      title: body.title != null ? String(body.title) : undefined,
      shift_date: body.shift_date != null ? String(body.shift_date) : undefined,
      from_name: body.from_name != null ? String(body.from_name) : undefined,
      from_user_id:
        body.from_user_id != null ? String(body.from_user_id) : undefined,
      to_name: body.to_name != null ? String(body.to_name) : undefined,
      to_user_id: body.to_user_id != null ? String(body.to_user_id) : undefined,
      note: body.note != null ? String(body.note) : undefined,
      progress_text:
        body.progress_text != null ? String(body.progress_text) : undefined,
      handover_text:
        body.handover_text != null ? String(body.handover_text) : undefined,
      plan_technician_ids,
      next_crew_technician_ids,
      now_crew_technician_ids,
      prev_mp_technician_ids,
      header_shift_code:
        body.header_shift_code != null
          ? String(body.header_shift_code)
          : undefined,
      header_next_shift_code:
        body.header_next_shift_code != null
          ? String(body.header_next_shift_code)
          : undefined,
      header_period:
        body.header_period != null ? String(body.header_period) : undefined,
      done: typeof body.done === "boolean" ? body.done : undefined,
      actor,
    });
    return NextResponse.json(row);
  } catch (e) {
    const message = e instanceof Error ? e.message : "Gagal update handover";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}

export async function DELETE(
  _req: Request,
  ctx: { params: Promise<{ id: string; handoverId: string }> }
) {
  const denied = await requireHandoverWritePermission();
  if (denied) return denied;
  try {
    const { handoverId } = await ctx.params;
    const actor = await getCurrentActor();
    const result = await deleteJobHandover(handoverId, actor);
    return NextResponse.json(result);
  } catch (e) {
    const message = e instanceof Error ? e.message : "Gagal hapus handover";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
