import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { cloneQuote } from "@/lib/cortex-api/quotes";

/**
 * Clone an existing quote into a fresh draft, ref-allocated for the current
 * year. Used when Mitchell needs to send a customer two side-by-side options
 * (e.g. with vs without certain inclusions) for the same job.
 *
 * The copy logic lives in cloneQuote (src/lib/cortex-api/quotes.ts) and is
 * shared with POST /api/cortex/quotes/{ref}/revise — what carries, what
 * resets and what is never copied (invoices, plan_files) is documented there.
 */
export async function POST(
  _req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params;
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }

  const result = await cloneQuote(supabase, id, { createdBy: user.id });
  if ("error" in result) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }
  return NextResponse.json({ id: result.id, ref: result.ref });
}
