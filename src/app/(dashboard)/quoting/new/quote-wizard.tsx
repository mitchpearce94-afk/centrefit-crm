"use client";

import { useState, useMemo, useRef, useEffect } from "react";
import { JobPicker } from "@/components/job-picker";
import { createClient } from "@/lib/supabase/client";
import { useRouter, useSearchParams } from "next/navigation";
import { autoTransitionJobStatus } from "@/lib/job-status-transitions";
import { useToast } from "@/components/ui/toast";
import { RichTextEditor } from "@/components/ui/rich-text-editor";
import {
  DEVICE_TYPES,
  DEFAULT_EXTRAS,
  PRODUCT_CATEGORIES,
  generateBOM,
  evaluateDependencyRules,
  autoAddItemsToBOM,
  isElecSupplied,
  calculateBOMTotals,
  calculateLabour,
  recalcLabour,
  checkMandatoryLabour,
  calculateQuoteSummary,
  electricianMultiplier,
  emptySubcontract,
  normaliseSubcontract,
  hasSubcontract,
  sellFromCost,
  subcontractTotals,
  generateScopeOfWorks,
  ONGOING_COST_CATALOGUE,
  parseScopeItem,
  lintQuote,
  blockingFindings,
  findingKey,
  planCountDiffs,
  expandKits,
} from "@/lib/quote-engine";
import type { DeviceTypeRow, KitComponent, TemplateSupply, KitAnswers, LintFinding, KitDiagnostic, QuoteSubcontract } from "@/lib/quote-engine";
import { GUIDED_STORAGE_KEY, type InterviewResult } from "@/lib/quote-engine/interview";
import type {
  DeviceCounts,
  SiteInfo,
  BOMItem,
  LabourData,
  ExtraItem,
  Product,
  QuoteSummary,
  LabourTimingOverrides,
  ElecOptions,
  DependencyRule,
} from "@/lib/quote-engine";

interface CustomerOption {
  id: string;
  name: string;
  customer_sites: { id: string; name: string; address: string | null; suburb: string | null; state: string | null; postcode: string | null }[];
  customer_contacts: { id: string; name: string; phone: string | null; mobile: string | null; email: string | null; is_primary: boolean }[];
}

interface PlanFile {
  id: string;
  name: string;
  client_name: string | null;
  site_name: string | null;
  site_address: string | null;
  state: string | null;
  device_counts: Record<string, number>;
  site_info: Record<string, number | boolean>;
  customer_id: string | null;
  job_id?: string | null;
  created_at: string;
  updated_at?: string | null;
  revision?: string | null;
}

interface QuoteProduct {
  id: string;
  name: string;
  sku: string;
  category: string;
  supplier: string;
  cost_price: number;
  markup: number;
  sell_price: number;
  device_type: string | null;
  scope_role: string | null;
  labour_code: string | null;
  image_url: string | null;
  requires_cable_run: boolean;
  is_default: boolean;
  is_active: boolean;
}

interface RuleTemplate {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  is_default: boolean;
  is_active: boolean;
  sort_order: number;
}

interface RuleRow {
  id: string;
  template_id: string | null;
  description: string;
  is_active: boolean;
  is_universal: boolean;
  trigger_code: string | null;
  trigger_condition: string;
  trigger_value: number | null;
  trigger_min: number | null;
  trigger_max: number | null;
  trigger_site_field: string | null;
  trigger_site_value: number | null;
  trigger_site_op: string | null;
  quantity_mode: string;
  quantity_value: number | null;
  quantity_site_field: string | null;
  quantity_multiplier: number | null;
  quantity_divisor: number | null;
  quantity_formula: string | null;
  quantity_custom_key: string | null;
  auto_add_product_id: string | null;
  sort_order: number;
  elec_supplied_phase: "rough_in" | "fit_off" | null;
}

function rulesForTemplate(allRules: RuleRow[], templateId: string | null, products: Product[]): DependencyRule[] {
  // Universal rules fire on every quote regardless of template; template-specific
  // rules only fire when their template matches. A rule with no template is
  // included as universal even if the flag isn't set, so older rules don't
  // silently drop out.
  return allRules
    .filter((r) => {
      if (!r.is_active || !r.auto_add_product_id) return false;
      if (r.is_universal) return true;
      if (!templateId) return false;
      return r.template_id === templateId;
    })
    .map<DependencyRule>((r) => {
      const product = products.find((p) => p.id === r.auto_add_product_id);
      return {
        id: r.id,
        preset: "",
        description: r.description,
        is_active: r.is_active,
        trigger_code: r.trigger_code,
        trigger_condition: r.trigger_condition,
        trigger_value: r.trigger_value ?? undefined,
        trigger_min: r.trigger_min ?? undefined,
        trigger_max: r.trigger_max ?? undefined,
        trigger_site_field: r.trigger_site_field ?? undefined,
        trigger_site_value: r.trigger_site_value ?? undefined,
        trigger_site_op: r.trigger_site_op ?? undefined,
        quantity_mode: r.quantity_mode,
        quantity_value: r.quantity_value ?? undefined,
        quantity_site_field: r.quantity_site_field ?? undefined,
        quantity_multiplier: r.quantity_multiplier ?? undefined,
        quantity_divisor: r.quantity_divisor ?? undefined,
        quantity_formula: r.quantity_formula ?? undefined,
        quantity_custom_key: r.quantity_custom_key ?? undefined,
        auto_add_product_id: r.auto_add_product_id ?? undefined,
        auto_add_product_sku: product?.sku ?? null,
        auto_add_product_name: product?.name ?? null,
        sort_order: r.sort_order,
        elec_supplied_phase: r.elec_supplied_phase ?? null,
      };
    });
}

const STEPS = ["Client", "Rules", "BOM", "Labour", "Extras", "Summary"];

// Manual-mode step labels. Step 1 (Rules) is skipped entirely and step 4
// (Extras) becomes "Scope" — a plain SoW textbox instead of the freight /
// electrician extras editor. Indices line up with the canonical STEPS array
// so the underlying step === N renders don't have to be re-indexed.
const STEPS_MANUAL_DISPLAY: { idx: number; label: string }[] = [
  { idx: 0, label: "Client" },
  { idx: 2, label: "BOM" },
  { idx: 3, label: "Labour" },
  { idx: 4, label: "Scope" },
  { idx: 5, label: "Summary" },
];

interface ManualLabourLine {
  id: string;
  description: string;
  category: string; // "Labour" | "Shipping" | "Call-out" | custom
  quantity: number;
  unitAmount: number; // sell per unit — what the customer pays (ex GST)
  unitCost?: number; // cost per unit — what it costs us; absent on lines saved before 2026-07 (backfilled on load)
}

const MANUAL_LABOUR_CATEGORIES = ["Labour", "Shipping", "Call-out", "Other"] as const;

// Seeded boilerplate for the manual-quote Scope of Works editor. Keeps the
// "no electrical works" exclusion + closing standards paragraph from the
// auto-generated SoW; drops the assumptions block (Mitchell: "no assumptions
// on that scope of works"). Stored as HTML so the TipTap editor + PDF/email
// renderers all share one format. Users edit the middle to describe the job.
const MANUAL_SCOPE_BOILERPLATE = `<p><strong>ANY AND ALL ELECTRICAL WORKS ARE NOT INCLUDED IN THIS QUOTE</strong></p><p>[Describe the scope of works for this job here.]</p><h3>Standards &amp; codes of practice</h3><p>Installation complies with: AS/NZS 2201.1-2007 (Intruder alarm systems) · AS 4806 (CCTV — management &amp; operation) · AS/NZS 62676.1.2:2020 (Video surveillance) · AS/NZS IEC 60839.11.1:2019 (Electronic access control) · AS/CA S009:2020 (Customer cabling — wiring rules)</p>`;

// Manual scopes are stored as HTML once the rich-text editor lands, but
// quotes drafted before that change are plain text. Convert legacy plain text
// to paragraph-wrapped HTML on load so TipTap renders it correctly.
function normaliseManualScope(value: string): string {
  if (!value) return value;
  if (/<[a-z!/]/i.test(value)) return value;
  return value
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`)
    .join('');
}

function defaultManualLabourLines(labourCostRate: number): ManualLabourLine[] {
  return [
    { id: `ml_${Math.random().toString(36).slice(2, 8)}`, description: "Labour", category: "Labour", quantity: 0, unitCost: labourCostRate, unitAmount: 150 },
    { id: `ml_${Math.random().toString(36).slice(2, 8)}`, description: "Call-out", category: "Call-out", quantity: 0, unitCost: 0, unitAmount: 80 },
    { id: `ml_${Math.random().toString(36).slice(2, 8)}`, description: "Shipping", category: "Shipping", quantity: 1, unitCost: 0, unitAmount: 0 },
  ];
}

// Lines saved before the cost column existed have no unitCost. Backfill:
// Labour-category lines get the billing-settings cost rate (so reopening an
// old quote immediately shows the real labour margin); everything else is
// treated as pass-through (cost == sell), matching the old behaviour.
function backfillLineCosts(lines: ManualLabourLine[], labourCostRate: number): ManualLabourLine[] {
  return lines.map((l) => ({
    ...l,
    unitCost: l.unitCost ?? (l.category === "Labour" ? labourCostRate : l.unitAmount),
  }));
}

const DRAFT_KEY = "centrefit-quote-draft";

interface ManualBomItem {
  product_id: string | null;
  product_name: string;
  sku: string;
  category: string;
  supplier: string;
  quantity: number;
  cost_price: number;
  sell_price: number;
  isCustom: boolean;
  fromKit?: string | null;
}

const inputClass =
  "block w-full rounded-md border border-border bg-input px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary";

function fmt(n: number): string {
  return n.toLocaleString("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

interface ExistingQuote {
  quoteId: string;
  ref: string;
  customerId: string;
  siteId?: string;
  jobId?: string;
  planId?: string;
  clientName: string;
  siteName: string;
  siteAddress: string;
  quoteType: string;
  templateId: string | null;
  siteInfo: SiteInfo;
  deviceCounts: DeviceCounts;
  labourData: LabourData | null;
  discountPercent: number;
  electricianCost?: number;
  /** Rough-in / fit-off portions of electricianCost (quotes.electrician_rough_in_cost / _fit_off_cost, 27 Nov 2026). */
  electricianRoughInCost?: number;
  electricianFitOffCost?: number;
  elecDoingRoughIn?: boolean;
  elecDoingFitOff?: boolean;
  lineItems: any[];
  extras: any[];
  /** quotes.subcontract — priced subcontractor scope (Dane / DWP Electrical style). */
  subcontract?: unknown;
  quoteMode?: "plan" | "manual";
  isInterstate?: boolean;
  manualScope?: string;
  /** Ongoing-cost ids ticked on the manual Scope step (ONGOING_COST_CATALOGUE ids). */
  manualOngoingCosts?: string[];
  manualLabourLines?: ManualLabourLine[];
  // Manually-entered PP1/PP2 amounts (manual progress quotes from the old system).
  manualPp1?: number;
  manualPp2?: number;
  /** Plan progress quotes: PP1 set by hand on the Summary step (ex GST); PP2 = total − PP1. */
  pp1Override?: number;
  /** Negotiated total typed on the Summary step (ex GST) — replaces the engine's total. */
  priceOverride?: number;
  // Quoting v2
  kitAnswers?: KitAnswers;
  interview?: InterviewResult | null;
  lintOverrides?: Record<string, string>;
}

export function QuoteWizard({
  customers,
  products: rawProducts,
  plans,
  existingQuote,
  billingSettings,
  jobs = [],
  labourTimings = [],
  templates = [],
  allRules = [],
  templateDeviceDefaults = [],
  kitContents = [],
  deviceTypes = [],
  kitComponents = [],
  templateSupply = [],
}: {
  customers: CustomerOption[];
  products: QuoteProduct[];
  plans: PlanFile[];
  existingQuote?: ExistingQuote;
  billingSettings?: any;
  jobs?: { id: string; number: string; customer_name: string | null; site_name: string | null }[];
  labourTimings?: { code: string; name: string; minutes_per: number }[];
  templates?: RuleTemplate[];
  allRules?: RuleRow[];
  templateDeviceDefaults?: { template_id: string; device_type: string; product_id: string }[];
  kitContents?: { kit_product_id: string; component_product_id: string; quantity: number }[];
  deviceTypes?: DeviceTypeRow[];
  kitComponents?: KitComponent[];
  templateSupply?: TemplateSupply[];
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const supabase = createClient();
  const { toast } = useToast();
  const isEditing = !!existingQuote;

  const [step, setStep] = useState(0);
  const [saving, setSaving] = useState(false);
  const planImportRef = useRef<HTMLInputElement>(null);
  const [selectedPlanId, setSelectedPlanId] = useState(existingQuote?.planId || "");
  const [quoteType, setQuoteType] = useState<"full" | "progress">(
    (existingQuote?.quoteType as "full" | "progress") || "full"
  );
  // Manual progress quotes (from the old system) let the operator type the PP1
  // and PP2 dollar amounts directly instead of deriving them from a cost/sell
  // split. Stored as strings for the inputs; parsed on save.
  const [manualPp1, setManualPp1] = useState<string>(
    existingQuote?.manualPp1 != null ? String(existingQuote.manualPp1) : ""
  );
  const [manualPp2, setManualPp2] = useState<string>(
    existingQuote?.manualPp2 != null ? String(existingQuote.manualPp2) : ""
  );
  // Plan progress quotes: PP1 typed by hand ("" = off). PP2 is never typed —
  // it is always total − PP1, so the two can't drift from the headline total
  // (Mitchell, 2026-09-15: Total Fusion SB came out 95k / 185k and needed
  // balancing without the totals moving).
  const [pp1Override, setPp1Override] = useState<string>(
    existingQuote?.pp1Override != null ? String(existingQuote.pp1Override) : ""
  );
  // Negotiated total (Mitchell, 2026-10-01: Snap Winston Hills "make the
  // quote 70,000 + GST"). Typed on the Summary step; the engine keeps its
  // list price alongside (pricing_snapshot.override) and PP2 absorbs the gap.
  const [priceOverride, setPriceOverride] = useState<string>(
    existingQuote?.priceOverride != null ? String(existingQuote.priceOverride) : ""
  );

  // Job linking. Accept either ?job= (from /plans CompletePlanModal) or
  // ?jobId= (historical alias) so links from any caller pre-fill.
  const [linkedJobId, setLinkedJobId] = useState(
    existingQuote?.jobId || searchParams.get("job") || searchParams.get("jobId") || "",
  );

  // Template selection — must be picked before BOM is generated
  const defaultTemplateId =
    existingQuote?.templateId ??
    templates.find((t) => t.is_default)?.id ??
    templates[0]?.id ??
    null;
  const [templateId, setTemplateId] = useState<string | null>(defaultTemplateId);
  // Per-template device -> product overrides (quote_template_device_defaults),
  // e.g. the REX button is DFMWES2261 on Planet Fitness but WEL1911 on Snap.
  const deviceDefaults: Record<string, string> = {};
  for (const d of templateDeviceDefaults) {
    if (d.template_id === templateId) deviceDefaults[d.device_type] = d.product_id;
  }

  // Step 1: Client
  const [customerId, setCustomerId] = useState(existingQuote?.customerId || "");
  const [siteId, setSiteId] = useState(existingQuote?.siteId || "");
  const [customerSearch, setCustomerSearch] = useState("");
  const [clientName, setClientName] = useState(existingQuote?.clientName || "");
  const [siteName, setSiteName] = useState(existingQuote?.siteName || "");
  const [siteAddress, setSiteAddress] = useState(existingQuote?.siteAddress || "");
  const [siteInfo, setSiteInfo] = useState<SiteInfo>(existingQuote?.siteInfo || {
    site_sqm: 0, door_count: 0, external_camera_count: 0,
    concrete_mount_black: 0, concrete_mount_white: 0,
    cardio_count: 0, tv_count: 0, ceiling_tv_count: 0,
    wall_tv_mount_count: 0, ceiling_tv_mount_count: 0,
    separate_studio_zone: false, mag_lock_glass: 0,
  });

  // Step 2: Devices
  const [deviceCounts, setDeviceCounts] = useState<DeviceCounts>(existingQuote?.deviceCounts || {});

  // Quoting v2 (docs/quoting-v2-CONTEXT.md): kit answers, what the engine
  // couldn't do, and the operator's overrides of blocking lint findings.
  const [kitAnswers, setKitAnswers] = useState<KitAnswers>(existingQuote?.kitAnswers ?? {});
  const [kitQuestions, setKitQuestions] = useState<{ component: KitComponent; kit: BOMItem; product: Product }[]>([]);
  const [bomDiagnostics, setBomDiagnostics] = useState<KitDiagnostic[]>([]);
  const [lintOverrides, setLintOverrides] = useState<Record<string, string>>(existingQuote?.lintOverrides ?? {});

  // Quote mode: plan-based or manual. MUST be declared before bomItems /
  // manualBomItems so the rehydration logic below can route saved line items
  // into the correct bucket.
  //
  // Default routing for a fresh wizard:
  //   - ?plan=…           → plan-based (came from a plan file)
  //   - ?job=… (no plan)  → plan if the job already has an unquoted plan
  //                         (PF Bundaberg 30 Sep: the job page link never
  //                         passed the plan, so the BOM opened empty);
  //                         otherwise manual (a job that wasn't planned)
  //   - no params         → plan (the standalone "New Quote" button)
  // Editing an existing quote always restores the saved mode.
  const jobParamPlan = (() => {
    if (existingQuote || searchParams.get("plan")) return null;
    const jobParam = searchParams.get("job") || searchParams.get("jobId");
    if (!jobParam) return null;
    return plans.find((p) => p.job_id === jobParam) ?? null;
  })();
  const [quoteMode, setQuoteMode] = useState<"plan" | "manual">(() => {
    if (existingQuote?.quoteMode) return existingQuote.quoteMode;
    const hasPlanParam = !!searchParams.get("plan");
    const hasJobParam = !!(searchParams.get("job") || searchParams.get("jobId"));
    if (hasJobParam && !hasPlanParam && !jobParamPlan) return "manual";
    return "plan";
  });

  // Saved line items get rehydrated into ONE bucket only — manualBomItems for
  // a saved manual quote, bomItems for a plan quote. Loading them into both
  // (or into the wrong bucket) is what caused manual quotes to look like plan
  // quotes on edit.
  const _savedAsBomItems = useMemo<BOMItem[]>(() => {
    if (!existingQuote?.lineItems?.length) return [];
    return existingQuote.lineItems.map((li: any) => ({
      device_type_code: li.device_type_code ?? null,
      device_type_legend: li.device_type_legend ?? null,
      category: li.category ?? "",
      product_id: li.product_id ?? null,
      product_name: li.product_name ?? "",
      sku: li.sku ?? "",
      supplier: li.supplier ?? "",
      quantity: li.quantity ?? 0,
      cost_price: Number(li.cost_price) || 0,
      markup: Number(li.markup) || 0,
      sell_price: Number(li.sell_price) || 0,
      notes: li.notes ?? "",
      auto_added: !!li.auto_added,
      rule_description: li.rule_description ?? null,
      // Round-trip the supply flags. Without these every re-save of a Snap
      // quote turned the customer-supplied reader back into a "QR code
      // reader" we supply (CF-2026-0118 / 0112, Mitchell 23 Nov 2026).
      customer_supplied: !!li.customer_supplied,
      kit_parent_product_id: li.kit_parent_product_id ?? null,
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Step 3: BOM — only populated for saved plan quotes; manual quotes route
  // their items to manualBomItems below.
  const [bomItems, setBomItems] = useState<BOMItem[]>(
    existingQuote?.quoteMode === "manual" ? [] : _savedAsBomItems
  );
  const [bomGenerated, setBomGenerated] = useState(
    existingQuote?.quoteMode !== "manual" && _savedAsBomItems.length > 0
  );
  // Guided quote (quoting-v2 D4): the interview answers, saved with the quote
  // so the "why is this on here" trail survives. `guidedPending` fires one
  // engine run once the prefilled state has landed.
  const [interview, setInterview] = useState<InterviewResult | null>(existingQuote?.interview ?? null);
  const [guidedPending, setGuidedPending] = useState(false);

  // Step 4: Labour
  const [labourData, setLabourData] = useState<LabourData | null>(existingQuote?.labourData || null);

  // Step 5: Extras
  const [extras, setExtras] = useState<ExtraItem[]>(
    existingQuote?.extras?.length
      ? existingQuote.extras.map((e: any) => ({ category: e.category, description: e.description, cost: e.cost, sell: e.sell }))
      : DEFAULT_EXTRAS.map((e) => ({ ...e }))
  );

  // Electrician — cost entered per phase (Mitchell, 27 Nov 2026: Sue / Mark
  // check the sparky's rough-in and fit-off invoices against the quote).
  // electricianCost (the total) is derived; it still drives lint, the sell
  // multiplier and job progress exactly as before. Quotes saved before the
  // split carry one figure: it lands on the single ticked phase, else "other".
  const [elecRoughInCost, setElecRoughInCost] = useState<number>(() => {
    const ri = Number(existingQuote?.electricianRoughInCost ?? 0), fo = Number(existingQuote?.electricianFitOffCost ?? 0), total = Number(existingQuote?.electricianCost ?? 0);
    if (ri > 0 || fo > 0) return ri;
    return total > 0 && existingQuote?.elecDoingRoughIn && !existingQuote?.elecDoingFitOff ? total : 0;
  });
  const [elecFitOffCost, setElecFitOffCost] = useState<number>(() => {
    const ri = Number(existingQuote?.electricianRoughInCost ?? 0), fo = Number(existingQuote?.electricianFitOffCost ?? 0), total = Number(existingQuote?.electricianCost ?? 0);
    if (ri > 0 || fo > 0) return fo;
    return total > 0 && existingQuote?.elecDoingFitOff && !existingQuote?.elecDoingRoughIn ? total : 0;
  });
  const [elecOtherCost, setElecOtherCost] = useState<number>(() => {
    const ri = Number(existingQuote?.electricianRoughInCost ?? 0), fo = Number(existingQuote?.electricianFitOffCost ?? 0), total = Number(existingQuote?.electricianCost ?? 0);
    if (ri > 0 || fo > 0) return Math.max(0, Math.round((total - ri - fo) * 100) / 100);
    const onePhase = (existingQuote?.elecDoingRoughIn ? 1 : 0) + (existingQuote?.elecDoingFitOff ? 1 : 0) === 1;
    return total > 0 && !onePhase ? total : 0;
  });
  const electricianCost = Math.round((elecRoughInCost + elecFitOffCost + elecOtherCost) * 100) / 100;
  const electricianSplit = { roughIn: elecRoughInCost, fitOff: elecFitOffCost };
  // Subcontractor scope — a second, separately-priced section on the quote
  // (Mitchell, 23 Nov 2026: Dane's electrical/lighting on Moffat Beach). Ours
  // is labelled as normal; theirs prints after it with its own total.
  const [subcontract, setSubcontract] = useState<QuoteSubcontract>(() => normaliseSubcontract(existingQuote?.subcontract) ?? emptySubcontract());
  const [elecDoingRoughIn, setElecDoingRoughIn] = useState(existingQuote?.elecDoingRoughIn ?? false);
  const [elecDoingFitOff, setElecDoingFitOff] = useState(existingQuote?.elecDoingFitOff ?? false);
  // isInterstate is now persisted per-quote (quotes.is_interstate). On edit
  // we restore the saved value so the elec markup (1.3x QLD vs 2x interstate)
  // stays exactly as the user saw it when they hit save. On create we derive
  // it from the site's state and keep it in sync as the user picks a site.
  const [isInterstate, setIsInterstate] = useState<boolean>(
    existingQuote?.isInterstate ?? (siteInfo.state ? siteInfo.state !== 'QLD' : false)
  );
  useEffect(() => {
    if (isEditing) return;
    setIsInterstate(siteInfo.state ? siteInfo.state !== 'QLD' : false);
  }, [siteInfo.state, isEditing]);

  // Step 6
  const [discountPercent, setDiscountPercent] = useState(existingQuote?.discountPercent ?? 0);

  // Manual mode state — rehydrate from saved line items if this quote was
  // saved in manual mode.
  const [manualScope, setManualScope] = useState(
    normaliseManualScope(
      existingQuote?.manualScope ??
        (existingQuote?.quoteMode === "manual" ? "" : MANUAL_SCOPE_BOILERPLATE),
    ),
  );
  // Ongoing costs on a manual quote. Plan quotes derive these from the BOM;
  // manual quotes have no BOM to read, so the operator ticks the ones that
  // apply on the Scope step. Stored as catalogue ids in labour_data.ongoing_costs
  // and rendered on the SoW (PDF, response page, proposal, job mirror) exactly
  // like a plan quote's.
  const [manualOngoingCosts, setManualOngoingCosts] = useState<string[]>(
    Array.isArray(existingQuote?.manualOngoingCosts) ? existingQuote.manualOngoingCosts : [],
  );
  function toggleManualOngoingCost(id: string, on: boolean) {
    setManualOngoingCosts((prev) => {
      const set = new Set(prev);
      if (on) set.add(id); else set.delete(id);
      // Keep catalogue order so the SoW lists them consistently.
      return ONGOING_COST_CATALOGUE.filter((c) => set.has(c.id)).map((c) => c.id);
    });
  }
  const [manualLabourLines, setManualLabourLines] = useState<ManualLabourLine[]>(
    existingQuote?.manualLabourLines && existingQuote.manualLabourLines.length > 0
      ? backfillLineCosts(existingQuote.manualLabourLines, billingSettings?.labour_cost_rate ?? 75)
      : defaultManualLabourLines(billingSettings?.labour_cost_rate ?? 75),
  );
  const [manualBomItems, setManualBomItems] = useState<ManualBomItem[]>(
    existingQuote?.quoteMode === "manual"
      ? _savedAsBomItems.map((item) => ({
          product_id: item.product_id,
          product_name: item.product_name,
          sku: item.sku,
          category: item.category,
          supplier: item.supplier,
          quantity: item.quantity,
          cost_price: item.cost_price,
          sell_price: item.sell_price,
          isCustom: !item.product_id,
        }))
      : []
  );
  // Legacy manual labour state — superseded by manualLabourLines. Kept so
  // old in-localStorage drafts (which still write these fields) don't fail
  // type checks when rehydrating. Not rendered anywhere.
  const [, setManualLabourHours] = useState(0);
  const [, setManualLabourAmount] = useState(0);
  const [, setManualCalloutDays] = useState(0);
  const [manualBomSearch, setManualBomSearch] = useState("");

  // Draft persistence
  const [showDraftBanner, setShowDraftBanner] = useState(false);

  // Map products
  const products: Product[] = useMemo(() =>
    rawProducts.map((p) => ({
      // Coalesce nullable text columns — a single null sku/supplier/name in
      // quote_products used to crash product search (.toLowerCase() on null).
      id: p.id, name: p.name ?? "", sku: p.sku ?? "", category: p.category ?? "",
      supplier: p.supplier ?? "", cost_price: p.cost_price, markup: p.markup,
      sell_price: p.sell_price, device_type: p.device_type,
      is_default: p.is_default, is_active: p.is_active,
      // Lint reads scope_role (panel / reader / NVR / lock presence) — without
      // it every role check was blind and security_without_panel fired on
      // quotes that carried the K6000 (CF-2026-0117 Raymond Terrace, 10 Nov).
      scope_role: p.scope_role ?? null, labour_code: p.labour_code ?? null,
    })), [rawProducts]);

  const selectedCustomer = customers.find((c) => c.id === customerId);
  const selectedSite = selectedCustomer?.customer_sites.find((s) => s.id === siteId);

  // Customer/site search results
  const customerSearchResults = useMemo(() => {
    if (!customerSearch || customerSearch.length < 2) return [];
    const q = customerSearch.toLowerCase();
    const results: { customerId: string; customerName: string; siteId?: string; siteName?: string }[] = [];
    for (const customer of customers) {
      if (customer.name.toLowerCase().includes(q)) {
        results.push({ customerId: customer.id, customerName: customer.name });
      }
      for (const site of customer.customer_sites) {
        if (site.name.toLowerCase().includes(q)) {
          results.push({ customerId: customer.id, customerName: customer.name, siteId: site.id, siteName: site.name });
        }
      }
    }
    return results.slice(0, 15);
  }, [customers, customerSearch]);

  // Select a customer and populate details
  function selectCustomer(id: string) {
    setCustomerId(id);
    setSiteId("");
    const cust = customers.find((c) => c.id === id);
    if (cust) {
      setClientName(cust.name);
      // Auto-select first site if available
      if (cust.customer_sites.length > 0) {
        const site = cust.customer_sites[0];
        setSiteId(site.id);
        setSiteName(site.name);
        const addrParts = [site.address, site.suburb, site.state, site.postcode].filter(Boolean);
        setSiteAddress(addrParts.join(", "));
      }
    }
  }

  // Select a site within the chosen customer
  function selectSite(id: string) {
    setSiteId(id);
    const site = selectedCustomer?.customer_sites.find((s) => s.id === id);
    if (site) {
      setSiteName(site.name);
      const addrParts = [site.address, site.suburb, site.state, site.postcode].filter(Boolean);
      setSiteAddress(addrParts.join(", "));
    }
  }

  // Select a plan from the dropdown
  function selectPlan(planId: string) {
    setSelectedPlanId(planId);
    if (!planId) return;
    const plan = plans.find((p) => p.id === planId);
    if (!plan) return;

    // Fill client details
    if (plan.client_name) setClientName(plan.client_name);
    if (plan.site_name) setSiteName(plan.site_name);
    if (plan.site_address) setSiteAddress(plan.site_address);

    // If plan has a linked customer, select them
    if (plan.customer_id) {
      selectCustomer(plan.customer_id);
    }

    // Fill site info + state
    setSiteInfo((prev) => ({
      ...prev,
      ...(plan.site_info ? {
        door_count: (plan.site_info.door_count as number) || prev.door_count,
        reed_switch_uncabled: (plan.site_info.reed_switch_uncabled as number) || 0,
        mag_lock_glass: (plan.site_info.mag_lock_glass as number) || 0,
      } : {}),
      state: plan.state || prev.state || 'QLD',
    }));

    // Fill device counts
    if (plan.device_counts && Object.keys(plan.device_counts).length > 0) {
      setDeviceCounts(plan.device_counts);
      setBomGenerated(false);
    }

    const totalDevices = Object.values(plan.device_counts || {}).reduce((a, b) => a + (b as number), 0);

    // Pick the template from the plan's naming (Bundaberg 30 Sep: a Planet
    // Fitness plan quoted on the default Snap template → fibre gateway, no PF
    // AV set). Only on a fresh quote and only before a BOM exists.
    let tplNote = "";
    if (!isEditing && !bomGenerated) {
      const hay = `${plan.client_name ?? ""} ${plan.site_name ?? ""} ${plan.name}`.toLowerCase();
      const match = templates.find((t) => t.name && hay.includes(t.name.toLowerCase()));
      if (match && match.id !== templateId) {
        setTemplateId(match.id);
        tplNote = ` · template set to ${match.name}`;
      }
    }
    toast(`Loaded ${totalDevices} devices from plan${tplNote}`);
  }

  // Guided quote: /quoting/guided stores the interview result in sessionStorage
  // and sends us here with ?guided=1. Prefill the plan-mode state from it and
  // run the engine once. The user lands on the Devices step with the BOM built.
  useEffect(() => {
    if (isEditing || searchParams.get("guided") !== "1") return;
    let raw: string | null = null;
    try { raw = sessionStorage.getItem(GUIDED_STORAGE_KEY); } catch { raw = null; }
    if (!raw) { toast("No guided answers found — start again from Guided quote", "error"); return; }
    try {
      const g = JSON.parse(raw) as InterviewResult & { templateId?: string };
      setQuoteMode("plan");
      if (g.templateId && templates.some((t) => t.id === g.templateId)) setTemplateId(g.templateId);
      setDeviceCounts(g.deviceCounts || {});
      setSiteInfo((prev) => ({ ...prev, ...(g.siteInfo || {}) }));
      setIsInterstate(!!g.flags?.isInterstate);
      setElecDoingRoughIn(!!g.flags?.elecDoingRoughIn);
      setElecDoingFitOff(!!g.flags?.elecDoingFitOff);
      setInterview({ deviceCounts: g.deviceCounts, siteInfo: g.siteInfo, flags: g.flags, systems: g.systems, answers: g.answers });
      setGuidedPending(true);
      try { sessionStorage.removeItem(GUIDED_STORAGE_KEY); } catch { /* ignore */ }
    } catch {
      toast("Couldn't read the guided answers", "error");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (!guidedPending) return;
    setGuidedPending(false);
    const items = generateWithKits();
    setBomItems(items);
    setBomGenerated(true);
    const n = Object.values(deviceCounts).reduce((a, b) => a + (b as number), 0);
    toast(`Built from your answers — ${n} devices, ${items.length} lines. Check the kit questions and add any extras.`);
    setStep(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [guidedPending]);

  // Auto-select plan from URL params (sent from Plan Builder's "Complete Plan")
  useEffect(() => {
    const planParam = searchParams.get("plan");
    if (selectedPlanId) return;
    // Opened from a job that already has a plan (no ?plan=): use that plan.
    if (!planParam) {
      if (jobParamPlan) {
        selectPlan(jobParamPlan.id);
        toast(`Using plan "${jobParamPlan.name}" from this job`);
      }
      return;
    }
    const plan = plans.find((p) => p.id === planParam);
    if (plan) {
      selectPlan(planParam);
    } else {
      // Plan may already have a quote_id (re-quoting) — fetch it directly
      supabase.from("plan_files").select("*").eq("id", planParam).single().then(({ data }) => {
        if (data) {
          plans.push(data);
          selectPlan(planParam);
        }
      });
    }
  }, []);

  // Customer + site are sourced from the linked job — re-fetch whenever the
  // user changes the Link-to-Job dropdown (also fires once on mount when the
  // wizard loads with ?job=X or with an existingQuote.jobId).
  useEffect(() => {
    if (!linkedJobId) return;
    supabase
      .from("jobs")
      .select("id, customer_id, site_id, customer:customers!customer_id(id, name, customer_sites(id, name, address, suburb, state, postcode))")
      .eq("id", linkedJobId)
      .single()
      .then(({ data }) => {
        if (!data) return;
        const job = data as any;
        if (job.customer_id) {
          if (!customers.find((c) => c.id === job.customer_id) && job.customer) {
            customers.push({
              id: job.customer.id,
              name: job.customer.name,
              customer_sites: job.customer.customer_sites ?? [],
              customer_contacts: [],
            });
          }
          setCustomerId(job.customer_id);
          setClientName(job.customer?.name ?? "");
        }
        if (job.site_id) {
          const site = job.customer?.customer_sites?.find((s: any) => s.id === job.site_id);
          setSiteId(job.site_id);
          if (site) {
            setSiteName(site.name);
            const addr = [site.address, site.suburb, site.state, site.postcode].filter(Boolean).join(", ");
            setSiteAddress(addr);
            if (site.state) {
              setSiteInfo((prev) => ({ ...prev, state: site.state }));
            }
          }
        }
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkedJobId]);

  // ── Draft persistence (new quotes only) ──
  // Restore draft on mount
  useEffect(() => {
    if (isEditing || searchParams.get("plan")) return;
    try {
      const raw = localStorage.getItem(DRAFT_KEY);
      if (raw) setShowDraftBanner(true);
    } catch {}
  }, []);

  function resumeDraft() {
    try {
      const raw = localStorage.getItem(DRAFT_KEY);
      if (!raw) return;
      const d = JSON.parse(raw);
      if (d.step != null) setStep(d.step);
      if (d.quoteMode) setQuoteMode(d.quoteMode);
      if (d.customerId) setCustomerId(d.customerId);
      if (d.siteId) setSiteId(d.siteId);
      if (d.clientName) setClientName(d.clientName);
      if (d.siteName) setSiteName(d.siteName);
      if (d.siteAddress) setSiteAddress(d.siteAddress);
      if (d.siteInfo) setSiteInfo(d.siteInfo);
      if (d.deviceCounts) setDeviceCounts(d.deviceCounts);
      if (d.bomItems) setBomItems(d.bomItems);
      if (d.labourData) setLabourData(d.labourData);
      if (d.extras) setExtras(d.extras);
      if (d.discountPercent != null) setDiscountPercent(d.discountPercent);
      if (d.quoteType) setQuoteType(d.quoteType);
      if (d.linkedJobId) setLinkedJobId(d.linkedJobId);
      if (d.selectedPlanId) setSelectedPlanId(d.selectedPlanId);
      if (d.manualScope) setManualScope(d.manualScope);
      if (Array.isArray(d.manualOngoingCosts)) setManualOngoingCosts(d.manualOngoingCosts.filter((x: unknown) => typeof x === "string"));
      if (d.manualBomItems) setManualBomItems(d.manualBomItems);
      if (d.manualLabourHours != null) setManualLabourHours(d.manualLabourHours);
      if (d.manualLabourAmount != null) setManualLabourAmount(d.manualLabourAmount);
      if (d.manualCalloutDays != null) setManualCalloutDays(d.manualCalloutDays);
      if (Array.isArray(d.manualLabourLines)) setManualLabourLines(backfillLineCosts(d.manualLabourLines, billingSettings?.labour_cost_rate ?? 75));
      if (d.manualPp1 != null) setManualPp1(d.manualPp1);
      if (d.manualPp2 != null) setManualPp2(d.manualPp2);
      if (d.pp1Override != null) setPp1Override(d.pp1Override);
      if (d.priceOverride != null) setPriceOverride(d.priceOverride);
      if (d.elecRoughInCost != null || d.elecFitOffCost != null || d.elecOtherCost != null) {
        setElecRoughInCost(Number(d.elecRoughInCost) || 0);
        setElecFitOffCost(Number(d.elecFitOffCost) || 0);
        setElecOtherCost(Number(d.elecOtherCost) || 0);
      } else if (d.electricianCost != null) {
        // Draft from before the split — one figure, keep it as "other".
        setElecOtherCost(Number(d.electricianCost) || 0);
      }
      if (d.elecDoingRoughIn != null) setElecDoingRoughIn(d.elecDoingRoughIn);
      if (d.elecDoingFitOff != null) setElecDoingFitOff(d.elecDoingFitOff);
      if (d.subcontract) { const sc = normaliseSubcontract(d.subcontract); if (sc) setSubcontract(sc); }
    } catch {}
    setShowDraftBanner(false);
  }

  function discardDraft() {
    try { localStorage.removeItem(DRAFT_KEY); } catch {}
    setShowDraftBanner(false);
  }

  // Save draft on meaningful state changes
  useEffect(() => {
    if (isEditing) return;
    const timer = setTimeout(() => {
      try {
        localStorage.setItem(DRAFT_KEY, JSON.stringify({
          step, quoteMode, customerId, siteId, clientName, siteName, siteAddress, siteInfo,
          deviceCounts, bomItems, labourData, extras, discountPercent, quoteType,
          linkedJobId, selectedPlanId, manualScope, manualOngoingCosts, manualBomItems, manualLabourLines,
          manualPp1, manualPp2, pp1Override, priceOverride,
          electricianCost, elecRoughInCost, elecFitOffCost, elecOtherCost,
          elecDoingRoughIn, elecDoingFitOff,
          subcontract,
        }));
      } catch {}
    }, 500);
    return () => clearTimeout(timer);
  }, [step, quoteMode, customerId, siteId, clientName, siteName, siteAddress, siteInfo,
    deviceCounts, bomItems, labourData, extras, discountPercent, quoteType,
    linkedJobId, selectedPlanId, manualScope, manualOngoingCosts, manualBomItems, manualLabourLines,
    manualPp1, manualPp2, pp1Override, priceOverride,
    electricianCost, elecRoughInCost, elecFitOffCost, elecOtherCost,
    elecDoingRoughIn, elecDoingFitOff, subcontract]);

  // Warn on unload
  useEffect(() => {
    if (isEditing) return;
    function handleBeforeUnload(e: BeforeUnloadEvent) {
      if (step > 0) {
        e.preventDefault();
      }
    }
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [isEditing, step]);

  // Upload .cfq file — saves to DB as a plan, then loads it
  async function handlePlanImport(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async (ev) => {
      try {
        const data = JSON.parse(ev.target?.result as string);
        if (data.source !== "centrefit-plan-builder") {
          toast("Not a valid Plan Builder export file", "error");
          return;
        }

        const { data: { user } } = await supabase.auth.getUser();

        // Save to plan_files table
        const planName = [data.project?.client, data.project?.projectName, data.project?.revision]
          .filter(Boolean).join(" - ") || file.name.replace(/\.cfq$/, "");

        const { data: newPlan, error } = await supabase.from("plan_files").insert({
          name: planName,
          client_name: data.project?.client || null,
          site_name: data.project?.projectName || null,
          site_address: data.project?.worksAddress || null,
          state: data.project?.state || 'QLD',
          device_counts: data.deviceCounts || {},
          site_info: data.siteInfo || {},
          floor_data: data.floors || null,
          raw_data: data,
          uploaded_by: user?.id ?? null,
        }).select("id").single();

        if (error) {
          toast(error.message, "error");
          return;
        }

        // Now load it
        if (newPlan) setSelectedPlanId(newPlan.id);
        if (data.project?.client) setClientName(data.project.client);
        if (data.project?.projectName) setSiteName(data.project.projectName);
        if (data.project?.worksAddress) setSiteAddress(data.project.worksAddress);
        if (data.siteInfo?.door_count) setSI("door_count", data.siteInfo.door_count);
        if (data.deviceCounts) {
          setDeviceCounts(data.deviceCounts);
          setBomGenerated(false);
        }

        const totalDevices = Object.values(data.deviceCounts || {}).reduce((a: number, b) => a + (b as number), 0);
        toast(`Imported ${totalDevices} devices — plan saved`);
        setStep(1);
      } catch {
        toast("Failed to import plan data", "error");
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  }

  // Device counts derived from BOM — so labour reflects BOM edits
  // (deletions, additions, qty changes) rather than original Step 2 counts.
  const bomDeviceCounts = useMemo(() => {
    const counts: DeviceCounts = {};
    for (const item of bomItems) {
      if (item.device_type_code) {
        counts[item.device_type_code] =
          (counts[item.device_type_code] ?? 0) + item.quantity;
      }
    }
    // Device types that never make a BOM line (existing PIRs, data/coax points,
    // integration cables) only exist in the plan's counts — carry them over so
    // labour still sees them once the BOM exists. CF-2026-0079 lost its
    // "Re-terminate existing detectors" line this way (Mitchell, 24 Sep).
    for (const dt of deviceTypes) {
      if ((dt.count_only || !dt.has_hardware) && (deviceCounts[dt.code] || 0) > 0) counts[dt.code] = deviceCounts[dt.code];
    }
    return counts;
  }, [bomItems, deviceTypes, deviceCounts]);

  // Track formula-driven labour lines the user has explicitly deleted, so
  // regen doesn't resurrect them. Keyed as `${sectionName}::${itemName}`.
  // Persisted inside labour_data.deleted_labour_keys so deletions survive
  // across save/edit cycles — without this, every BOM change after re-opening
  // a saved quote was resurrecting items the user had previously deleted.
  const [deletedLabourKeys, setDeletedLabourKeys] = useState<Set<string>>(
    () => new Set<string>(
      Array.isArray((existingQuote?.labourData as any)?.deleted_labour_keys)
        ? (existingQuote!.labourData as any).deleted_labour_keys
        : []
    )
  );
  const labourKey = (sectionName: string, itemName: string) =>
    `${sectionName}::${itemName}`;

  // Derive labour-engine maps from the timings array prop
  const labourTimingOverrides = useMemo<Record<string, number>>(
    () => Object.fromEntries(labourTimings.map((t) => [t.code, t.minutes_per])),
    [labourTimings],
  );
  const labourTimingsMap = useMemo<Record<string, { code: string; name: string; minutes_per: number }>>(
    () => Object.fromEntries(labourTimings.map((t) => [t.code, t])),
    [labourTimings],
  );

  // Build BOM labour lines for the engine. Three signals encoded:
  //   1. Fit Off labour aggregated by labour_code (one entry per code)
  //   2. Cable-run flags per BOM line (one entry per cabled line)
  //   3. Scope-role presence per BOM line (one entry per scope role)
  // The engine reads each as needed.
  const bomLabourLines = useMemo(() => {
    const productLookup = new Map(rawProducts.map((p) => [p.id, p]));
    const source = quoteMode === "manual" ? manualBomItems : bomItems;

    // 1. Aggregate by labour_code (Fit Off)
    const fitOffTotals = new Map<string, number>();
    for (const line of source) {
      if (!line.product_id) continue;
      const product = productLookup.get(line.product_id);
      const code = product?.labour_code;
      if (!code || code === 'none') continue;
      fitOffTotals.set(code, (fitOffTotals.get(code) ?? 0) + line.quantity);
    }
    // 2. Per-line cable-run signals (Rough In)
    const cableLines: { labour_code: null; quantity: number; requires_cable: true; scope_role: null }[] = [];

    // Cable-only device types (data/coax points, integration cables) have no
    // BOM line but are real cable runs with their own fit-off timing
    // (quote_device_types.labour_code). Count-only types (existing PIRs) are
    // neither — the labour engine re-terminates them from the device counts.
    if (quoteMode !== "manual") {
      for (const dt of deviceTypes) {
        const n = deviceCounts[dt.code] || 0;
        if (n <= 0 || dt.has_hardware || dt.count_only) continue;
        if (dt.labour_code && dt.labour_code !== "none") fitOffTotals.set(dt.labour_code, (fitOffTotals.get(dt.labour_code) ?? 0) + n);
        cableLines.push({ labour_code: null, quantity: n, requires_cable: true, scope_role: null });
      }
    }
    const fitOffLines = Array.from(fitOffTotals.entries()).map(
      ([labour_code, quantity]) => ({ labour_code, quantity, scope_role: null })
    );
    // 3. Per-line scope-role presence (Commissioning system detection)
    const scopeLines: { labour_code: null; scope_role: string; quantity: number }[] = [];
    for (const line of source) {
      if (!line.product_id || line.quantity <= 0) continue;
      const product = productLookup.get(line.product_id);
      if (!product) continue;
      if (product.requires_cable_run) {
        cableLines.push({ labour_code: null, quantity: line.quantity, requires_cable: true, scope_role: null });
      }
      if (product.scope_role && product.scope_role !== 'none') {
        scopeLines.push({ labour_code: null, scope_role: product.scope_role, quantity: line.quantity });
      }
    }

    return [...fitOffLines, ...cableLines, ...scopeLines];
  }, [bomItems, manualBomItems, quoteMode, rawProducts, deviceTypes, deviceCounts]);

  function regenerateLabour() {
    // A saved quote with lines is "generated" even if a count edit flipped
    // the flag — labour must read the lines that are actually on the quote.
    const source = bomGenerated || (quoteMode === "plan" && bomItems.length > 0) ? bomDeviceCounts : deviceCounts;
    const fresh = calculateLabour(source, siteInfo, billingSettings ? {
      labourCostRate: billingSettings.labour_cost_rate,
      labourSellRate: billingSettings.labour_sell_rate,
    } : {}, labourTimingOverrides, { elecDoingRoughIn, elecDoingFitOff, isManualQuote: quoteMode === "manual" }, bomLabourLines, labourTimingsMap);

    if (!labourData) {
      setLabourData(fresh);
      return;
    }

    // Merge with existing labourData:
    // - Drop fresh items the user has deleted (tracked in deletedLabourKeys)
    // - Formula items with hour overrides: preserve the override
    // - Custom items (isCustom): preserved entirely
    const merged = {
      ...fresh,
      sections: fresh.sections.map((section) => {
        const oldSection = labourData.sections.find((s) => s.name === section.name);
        if (!oldSection) {
          return {
            ...section,
            items: section.items.filter(
              (it) => !deletedLabourKeys.has(labourKey(section.name, it.name))
            ),
          };
        }

        const mergedFormulaItems = section.items
          .filter(
            (it) => !deletedLabourKeys.has(labourKey(section.name, it.name))
          )
          .map((newItem) => {
            const oldItem = oldSection.items.find(
              (it) => it.name === newItem.name && !it.isCustom
            );
            if (!oldItem) return newItem;
            const userOverrode =
              Math.abs(oldItem.hours - oldItem.defaultHours) > 0.001;
            return userOverrode ? { ...newItem, hours: oldItem.hours } : newItem;
          });

        const customItems = oldSection.items.filter((it) => it.isCustom);
        return { ...section, items: [...mergedFormulaItems, ...customItems] };
      }),
    };
    setLabourData(recalcLabour(merged));
  }

  // Auto-recompute labour whenever the BOM changes (after initial generation).
  // regenerateLabour() preserves both:
  //   - user-added custom labour lines (isCustom flag)
  //   - manual hour overrides on formula lines (hours != defaultHours)
  // so BOM edits update the formula values without wiping the user's tweaks.
  const labourFirstSync = useRef(true);
  useEffect(() => {
    if (labourFirstSync.current) {
      labourFirstSync.current = false;
      return;
    }
    if (!labourData) return;
    if (quoteMode === "plan" && !bomGenerated) return;
    // EDIT MODE — never auto-regen labour from BOM mutations. Labour only
    // changes when the user explicitly edits a labour row.
    if (isEditing) return;
    regenerateLabour();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bomItems, manualBomItems]);

  function enterStep(newStep: number) {
    // EDIT MODE — never auto-regenerate. The saved quote is the source of
    // truth; nothing should change just by walking through the steps.
    // (Explicit user actions like clicking "Regenerate BOM" or editing a
    // BOM line still work — those go through other code paths.)
    if (isEditing) {
      // Nothing to protect when there are no lines (template changed →
      // BOM cleared, or a saved plan quote that never had one): generate.
      if (quoteMode === "plan" && newStep === 2 && bomItems.length === 0) {
        setBomItems(generateWithKits());
        setBomGenerated(true);
        setCountBaseline({ ...deviceCounts });
      }
      setStep(newStep);
      document.querySelector('main')?.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    if (quoteMode === "plan") {
      if (newStep === 2 && !bomGenerated) {
        setBomItems(generateWithKits());
        setBomGenerated(true);
      }
      if (newStep === 3 && !labourData) {
        regenerateLabour();
      }
      // Regenerate labour before summary in case elec toggles changed on extras step
      if (newStep === 5) {
        regenerateLabour();
      }
    } else if (quoteMode === "manual") {
      // Manual mode owns its own labour state (manualLabourLines). We never
      // auto-generate plan-style labourData here — that flow is reserved for
      // plan-based quotes.
      // Skip the Rules step entirely going forward; clicking Back from BOM
      // also lands on Client, not Rules.
      if (newStep === 1) {
        newStep = step < 1 ? 2 : 0;
      }
    }
    setStep(newStep);
    document.querySelector('main')?.scrollTo({ top: 0, behavior: 'smooth' });
  }

  /** generateBOM with the v2 inputs: device types from the table, template
   *  supply, approved kits and the answers so far. Records what the engine
   *  couldn't do (for lint) and any kit question still open. */
  function generateWithKits(answers: KitAnswers = kitAnswers): BOMItem[] {
    const rules = rulesForTemplate(allRules, templateId, products);
    const diagnostics: KitDiagnostic[] = [];
    const questions: { component: KitComponent; kit: BOMItem; product: Product }[] = [];
    const items = generateBOM(deviceCounts, products, rules, siteInfo, { elecDoingRoughIn, elecDoingFitOff }, deviceDefaults, kitContents, {
      deviceTypes, kitComponents, kitAnswers: answers, templateSupply, templateId, diagnostics, kitQuestions: questions,
    });
    setBomDiagnostics(diagnostics);
    setKitQuestions(questions);
    return items;
  }

  /** Manual quotes get kits too (Mitchell 23 Sep): adding a kit product appends its
   *  approved components; 'ask' components surface as questions. */
  function manualKitLines(p: Product, qty: number, answers: KitAnswers): { lines: ManualBomItem[]; questions: { component: KitComponent; kit: BOMItem; product: Product }[] } {
    const seed: BOMItem = { device_type_code: null, device_type_legend: null, category: p.category, product_id: p.id, product_name: p.name, sku: p.sku, supplier: p.supplier, quantity: qty, cost_price: p.cost_price, markup: p.markup, sell_price: p.sell_price, notes: "", auto_added: false, rule_description: null };
    const r = expandKits([seed], products, kitComponents, { deviceCounts: {}, siteInfo, kitAnswers: answers });
    return {
      lines: r.added.map((a) => ({ product_id: a.product_id, product_name: a.product_name, sku: a.sku, category: a.category, supplier: a.supplier, quantity: a.quantity, cost_price: a.cost_price, sell_price: a.sell_price, isCustom: false, fromKit: p.name })),
      questions: r.questions,
    };
  }

  function regenerateBOM() {
    // Edit mode — regen wipes any manual BOM tweaks the user made before
    // saving (price overrides, removed rule-added items, custom additions).
    // Force a confirm so it's never accidental.
    if (isEditing) {
      const ok = window.confirm(
        "Regenerate BOM? This re-runs dependency rules and will overwrite any manual changes you made to line items in this quote."
      );
      if (!ok) return;
    }
    setBomItems(generateWithKits());
    setBomGenerated(true);
    setCountBaseline({ ...deviceCounts });
  }

  // ── Per-device count changes (Mitchell 30 Sep) ──
  // A saved quote's lines never move on their own. Changing one device count
  // runs the engine twice — at the saved counts and at saved + this change —
  // and nets only the DIFFERENCE onto the existing lines. Hand tweaks (price
  // overrides, deleted rule lines, custom additions) survive; a full
  // "Regenerate BOM" is the only thing that replaces the lot.
  const [countBaseline, setCountBaseline] = useState<DeviceCounts>(existingQuote?.deviceCounts || {});

  function engineAt(counts: DeviceCounts): BOMItem[] {
    const rules = rulesForTemplate(allRules, templateId, products);
    return generateBOM(counts, products, rules, siteInfo, { elecDoingRoughIn, elecDoingFitOff }, deviceDefaults, kitContents, {
      deviceTypes, kitComponents, kitAnswers, templateSupply, templateId, diagnostics: [], kitQuestions: [],
    });
  }

  function bomLineKey(b: BOMItem): string {
    return `${b.device_type_code ?? ""}|${b.product_id ?? b.product_name}|${b.auto_added ? 1 : 0}|${b.kit_parent_product_id ?? ""}`;
  }

  /** Device codes whose count differs from the saved (or last-applied) count. */
  const changedDeviceCodes = useMemo(() => {
    const codes = new Set([...Object.keys(countBaseline), ...Object.keys(deviceCounts)]);
    return [...codes].filter((c) => (deviceCounts[c] || 0) !== (countBaseline[c] || 0)).sort();
  }, [deviceCounts, countBaseline]);

  // The plan this quote was built from. Its counts are the source of truth;
  // the quote's copy only changes when the plan is (re)selected or reloaded
  // here, so a plan saved after the quote drifts (Diggers Rest, 4 Nov 2026:
  // Veyla Protect camera on the plan, nothing on the quote).
  const linkedPlan = useMemo(() => (quoteMode === "plan" && selectedPlanId ? plans.find((p) => p.id === selectedPlanId) ?? null : null), [quoteMode, selectedPlanId, plans]);
  const planDrift = useMemo(() => planCountDiffs(linkedPlan?.device_counts, deviceCounts, deviceTypes), [linkedPlan, deviceCounts, deviceTypes]);

  /** Take the plan's counts as they are now. On a saved quote each changed
   *  device nets only its own difference onto the BOM (same as Apply). */
  function reloadFromPlan() {
    if (!linkedPlan) return;
    const planCounts: DeviceCounts = { ...(linkedPlan.device_counts ?? {}) };
    const next: DeviceCounts = {};
    for (const code of new Set([...Object.keys(deviceCounts), ...Object.keys(planCounts)])) next[code] = planCounts[code] || 0;
    const changed = Object.keys(next).filter((c) => (next[c] || 0) !== (deviceCounts[c] || 0)).sort();
    if (changed.length === 0) { toast("Counts already match the plan"); return; }
    setDeviceCounts(next);
    if (isEditing && bomItems.length > 0) {
      const toApply = changed.filter((c) => (next[c] || 0) !== (countBaseline[c] || 0));
      if (toApply.length) applyDeviceChanges(toApply, next);
      else { setBomGenerated(true); toast("Counts reloaded from the plan"); }
    } else {
      setBomGenerated(false);
      const legend = changed.map((c) => deviceTypes.find((d) => d.code === c)?.legend ?? c).slice(0, 4).join(", ");
      toast(`Counts reloaded from the plan — ${changed.length} changed (${legend}${changed.length > 4 ? ", …" : ""}). BOM regenerates on the next step.`);
    }
  }

  function applyDeviceChanges(codes: string[], counts: DeviceCounts = deviceCounts) {
    if (codes.length === 0) return;
    const target: DeviceCounts = { ...countBaseline };
    for (const c of codes) target[c] = counts[c] || 0;

    const sum = (items: BOMItem[]) => {
      const m = new Map<string, { qty: number; line: BOMItem }>();
      for (const b of items) {
        const k = bomLineKey(b);
        const e = m.get(k);
        if (e) e.qty += b.quantity; else m.set(k, { qty: b.quantity, line: b });
      }
      return m;
    };
    const before = sum(engineAt(countBaseline));
    const after = sum(engineAt(target));
    const deltas: { key: string; delta: number; line: BOMItem }[] = [];
    for (const [k, v] of after) {
      const d = v.qty - (before.get(k)?.qty ?? 0);
      if (d !== 0) deltas.push({ key: k, delta: d, line: v.line });
    }
    for (const [k, v] of before) if (!after.has(k)) deltas.push({ key: k, delta: -v.qty, line: v.line });

    const next = [...bomItems];
    const changes: string[] = [];
    for (const { key, delta, line } of deltas) {
      let idx = next.findIndex((x) => bomLineKey(x) === key);
      if (idx < 0 && line.product_id) idx = next.findIndex((x) => x.product_id === line.product_id);
      if (idx >= 0) {
        const q = next[idx].quantity + delta;
        changes.push(`${next[idx].product_name} ${delta > 0 ? "+" : ""}${delta}`);
        if (q <= 0) next.splice(idx, 1); else next[idx] = { ...next[idx], quantity: q };
      } else if (delta > 0) {
        next.push({ ...line, quantity: delta });
        changes.push(`${line.product_name} +${delta} (new)`);
      }
    }
    setBomItems(next);
    setCountBaseline(target);
    setBomGenerated(true);
    const legend = codes.map((c) => deviceTypes.find((d) => d.code === c)?.legend ?? c).join(", ");
    if (changes.length === 0) {
      toast(`${legend}: no BOM lines change (count-only or cable-only) — recalculate labour on the Labour step`);
    } else {
      const shown = changes.slice(0, 3).join(" · ");
      toast(`${legend}: ${changes.length} line${changes.length === 1 ? "" : "s"} adjusted — ${shown}${changes.length > 3 ? ` +${changes.length - 3} more` : ""}. Recalculate labour on the Labour step.`);
    }
  }

  // Reconcile electrician-supplied materials when the elec scope toggles flip.
  // Rules flagged elec_supplied_phase have their products stripped from the BOM
  // while the electrician covers that phase, and restored (at rule-calculated
  // quantities) when the toggle comes back off. Other BOM lines — including
  // manual edits — are untouched. First render is skipped so opening a saved
  // quote never silently rewrites its line items.
  const elecReconcileFirstRun = useRef(true);
  useEffect(() => {
    if (elecReconcileFirstRun.current) {
      elecReconcileFirstRun.current = false;
      return;
    }
    if (quoteMode !== "plan" || !bomGenerated) return;
    const rules = rulesForTemplate(allRules, templateId, products);
    const flagged = rules.filter((r) => r.elec_supplied_phase);
    if (flagged.length === 0) return;
    const elec = { elecDoingRoughIn, elecDoingFitOff };
    const stripIds = new Set(flagged.filter((r) => isElecSupplied(r, elec)).map((r) => r.auto_add_product_id));
    const restoreRules = flagged.filter((r) => !stripIds.has(r.auto_add_product_id));
    setBomItems((prev) => {
      const next = prev.filter((b) => !(b.auto_added && b.product_id && stripIds.has(b.product_id)));
      const restoreItems = autoAddItemsToBOM(evaluateDependencyRules(restoreRules, deviceCounts, products, siteInfo));
      for (const item of restoreItems) {
        if (!next.some((b) => b.product_id === item.product_id)) next.push(item);
      }
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [elecDoingRoughIn, elecDoingFitOff]);

  const bomTotals = useMemo(() => calculateBOMTotals(bomItems), [bomItems]);

  // Manual BOM totals
  const manualBomTotals = useMemo(() => {
    let totalCost = 0, totalSell = 0;
    for (const item of manualBomItems) {
      totalCost += item.cost_price * item.quantity;
      totalSell += item.sell_price * item.quantity;
    }
    return { totalCost, totalSell, totalProfit: totalSell - totalCost, itemCount: manualBomItems.reduce((s, i) => s + i.quantity, 0) };
  }, [manualBomItems]);

  // Manual labour data builder. Manual quotes are driven by an invoice-style
  // line-item editor (description × qty × cost/sell per unit). Each line
  // carries its own cost so labour margin flows into profit, same as
  // plan-mode — lines saved before the cost column existed are backfilled
  // on load (see backfillLineCosts).
  const costRate = billingSettings?.labour_cost_rate ?? 75;
  const sellRate = billingSettings?.labour_sell_rate ?? 150;
  const itServiceRate = billingSettings?.it_service_labour_rate ?? 120;

  const manualLabourData: LabourData = useMemo(() => {
    const sectionsByCategory = new Map<string, { name: string; totalSell: number; totalCost: number; lines: ManualLabourLine[] }>();
    for (const line of manualLabourLines) {
      const cat = line.category || "Labour";
      const qty = Number(line.quantity) || 0;
      const lineSell = qty * (Number(line.unitAmount) || 0);
      const lineCost = qty * (Number(line.unitCost ?? line.unitAmount) || 0);
      if (!sectionsByCategory.has(cat)) sectionsByCategory.set(cat, { name: cat, totalSell: 0, totalCost: 0, lines: [] });
      const section = sectionsByCategory.get(cat)!;
      section.totalSell += lineSell;
      section.totalCost += lineCost;
      section.lines.push(line);
    }
    const sections = Array.from(sectionsByCategory.values()).map((s) => ({
      name: s.name,
      mandatory: false,
      warning: null,
      items: s.lines.map((l) => ({
        name: l.description || s.name,
        formula: `${l.quantity || 0} × $${l.unitAmount || 0}`,
        defaultHours: Number(l.quantity) || 0,
        hours: Number(l.quantity) || 0,
        unitRate: Number(l.unitAmount) || 0,
        unitLabel: s.name === "Labour" ? "hrs" : "x",
      })),
      totalHours: s.lines.reduce((sum, l) => sum + (Number(l.quantity) || 0), 0),
      totalCost: s.totalCost,
      totalSell: s.totalSell,
    }));
    return {
      sections,
      fixedCosts: [],
      grandTotalHours: sections.reduce((sum, s) => sum + s.totalHours, 0),
      grandTotalCost: sections.reduce((sum, s) => sum + s.totalCost, 0),
      grandTotalSell: sections.reduce((sum, s) => sum + s.totalSell, 0),
      costRate,
      sellRate,
    };
  }, [manualLabourLines, costRate, sellRate]);

  // Manual BOM items converted to BOMItem format for summary calculation
  const manualBomAsBomItems: BOMItem[] = useMemo(() =>
    manualBomItems.map((item) => ({
      device_type_code: null,
      device_type_legend: null,
      category: item.category || "Manual",
      product_id: item.product_id,
      product_name: item.product_name,
      sku: item.sku,
      supplier: item.supplier,
      quantity: item.quantity,
      cost_price: item.cost_price,
      markup: item.sell_price > 0 && item.cost_price > 0 ? (item.sell_price / item.cost_price) - 1 : 0,
      sell_price: item.sell_price,
      notes: "",
      auto_added: false,
      rule_description: null,
    })), [manualBomItems]);

  // Product search for manual BOM
  const manualBomSearchResults = useMemo(() => {
    if (!manualBomSearch || manualBomSearch.length < 2) return [];
    const q = manualBomSearch.toLowerCase();
    return products.filter((p) =>
      (p.name ?? "").toLowerCase().includes(q) || (p.sku ?? "").toLowerCase().includes(q)
    ).slice(0, 10);
  }, [products, manualBomSearch]);

  // Parsed once here so the summary memo (below) and the Summary-step
  // validation both see the same number. Manual progress quotes type PP1/PP2
  // directly, so the override doesn't apply there.
  const priceOverrideNum = Math.round((parseFloat(priceOverride) || 0) * 100) / 100;
  const priceOverrideExGST = quoteMode === "manual" && quoteType === "progress" ? 0 : priceOverrideNum;
  const summary: QuoteSummary | null = useMemo(() => {
    if (quoteMode === "manual") {
      // Manual mode is driven by the line-item editor — no BOM-derived
      // labour and no extras rows, but the electrician quote gets the same
      // treatment as plan mode (cost + 30% margin, 2x interstate) so its
      // margin lands in profit.
      return calculateQuoteSummary(manualBomAsBomItems, manualLabourData, [], { discountPercent, electricianCost, electricianSplit, isInterstate, elecDoingRoughIn, elecDoingFitOff, priceOverrideExGST, subcontract });
    }
    if (!labourData) return null;
    return calculateQuoteSummary(bomItems, labourData, extras, { discountPercent, electricianCost, electricianSplit, isInterstate, elecDoingRoughIn, elecDoingFitOff, priceOverrideExGST, subcontract });
  // eslint-disable-next-line react-hooks/exhaustive-deps -- electricianSplit is rebuilt each render; its parts are the deps
  }, [quoteMode, bomItems, labourData, extras, discountPercent, electricianCost, elecRoughInCost, elecFitOffCost, isInterstate, elecDoingRoughIn, elecDoingFitOff, priceOverrideExGST, subcontract, manualBomAsBomItems, manualLabourData]);

  // Manual progress quotes use directly-entered PP1/PP2 amounts; everything
  // else derives the split from the cost/sell breakdown in `summary`.
  const isManualProgress = quoteMode === "manual" && quoteType === "progress";
  const manualPp1Num = parseFloat(manualPp1) || 0;
  const manualPp2Num = parseFloat(manualPp2) || 0;
  // Plan progress quotes with a hand-set PP1: PP2 is derived, never typed.
  const pp1OverrideOn = quoteType === "progress" && !isManualProgress && pp1Override !== "";
  const pp1OverrideNum = Math.round((parseFloat(pp1Override) || 0) * 100) / 100;
  const totalForSplit = Math.round((summary?.totalExGST ?? 0) * 100) / 100;
  const pp1OverrideError = !pp1OverrideOn
    ? null
    : pp1OverrideNum <= 0
      ? "Enter the PP1 amount (ex GST)"
      : pp1OverrideNum >= totalForSplit
        ? `PP1 must be less than the quote total ($${fmt(totalForSplit)} ex GST)`
        : null;
  const pp1OverrideValid = pp1OverrideOn && !pp1OverrideError;
  const effPp1 = isManualProgress ? manualPp1Num : pp1OverrideValid ? pp1OverrideNum : (summary?.pp1.total ?? 0);
  const effPp2 = isManualProgress
    ? manualPp2Num
    : pp1OverrideValid
      ? Math.round((totalForSplit - pp1OverrideNum) * 100) / 100
      : (summary?.pp2.total ?? 0);
  const priceOverrideOn = !isManualProgress && priceOverride !== "";
  const priceOverrideError = !priceOverrideOn
    ? null
    : priceOverrideNum <= 0
      ? "Enter the negotiated total (ex GST)"
      : quoteType === "progress" && priceOverrideNum <= effPp1
        ? `Total must be more than PP1 ($${fmt(effPp1)} ex GST) or PP2 goes to zero`
        : null;

  const labourWarnings = useMemo(() => {
    if (quoteMode === "manual") return [];
    return labourData ? checkMandatoryLabour(labourData) : [];
  }, [quoteMode, labourData]);

  function setSI(field: keyof SiteInfo, value: number | boolean) {
    setSiteInfo((prev) => ({ ...prev, [field]: value }));
  }

  function setDC(code: string, value: number) {
    setDeviceCounts((prev) => ({ ...prev, [code]: Math.max(0, value) }));
    setBomGenerated(false);
  }

  function updateLabourHours(si: number, ii: number, hours: number) {
    if (!labourData) return;
    const updated = {
      ...labourData,
      sections: labourData.sections.map((s, idx) =>
        idx !== si ? s : {
          ...s,
          items: s.items.map((item, jdx) =>
            jdx !== ii ? item : { ...item, hours: Math.max(0, hours) }
          ),
        }
      ),
    };
    setLabourData(recalcLabour(updated));
  }

  function updateLabourName(si: number, ii: number, name: string) {
    if (!labourData) return;
    setLabourData({
      ...labourData,
      sections: labourData.sections.map((s, idx) =>
        idx !== si ? s : {
          ...s,
          items: s.items.map((item, jdx) =>
            jdx !== ii ? item : { ...item, name }
          ),
        }
      ),
    });
  }

  function addLabourLine(si: number) {
    if (!labourData) return;
    const newItem = {
      name: "",
      formula: "Manual",
      defaultHours: 0,
      hours: 0,
      isCustom: true,
    };
    const updated = {
      ...labourData,
      sections: labourData.sections.map((s, idx) =>
        idx !== si ? s : { ...s, items: [...s.items, newItem] }
      ),
    };
    setLabourData(recalcLabour(updated));
  }

  function deleteLabourLine(si: number, ii: number) {
    if (!labourData) return;
    const section = labourData.sections[si];
    const item = section?.items[ii];
    if (!item) return;

    // For formula-driven items, remember the deletion so regen doesn't resurrect it.
    if (!item.isCustom) {
      setDeletedLabourKeys((prev) => {
        const next = new Set(prev);
        next.add(labourKey(section.name, item.name));
        return next;
      });
    }

    const updated = {
      ...labourData,
      sections: labourData.sections.map((s, idx) =>
        idx !== si ? s : { ...s, items: s.items.filter((_, jdx) => jdx !== ii) }
      ),
    };
    setLabourData(recalcLabour(updated));
  }

  // Quoting v2 D5 — the completeness check on whatever BOM this quote has.
  const lintFindings = useMemo<LintFinding[]>(() => {
    const items: BOMItem[] = quoteMode === "manual"
      ? manualBomItems.map((m) => ({ device_type_code: null, device_type_legend: null, category: m.category, product_id: m.product_id, product_name: m.product_name, sku: m.sku, supplier: m.supplier, quantity: m.quantity, cost_price: m.cost_price, markup: 0, sell_price: m.sell_price, notes: "", auto_added: false, rule_description: null }))
      : bomItems;
    if (!items.length) return [];
    return lintQuote({
      bomItems: items, deviceCounts, siteInfo, products, deviceTypes,
      rules: rulesForTemplate(allRules, templateId, products), kitComponents, templateId, templateSupply,
      elecDoingRoughIn, elecDoingFitOff, isInterstate, electricianCost, labourTimingCodes: labourTimings.map((t) => t.code),
      unansweredKitQuestions: kitQuestions.map((q) => ({ component: q.component, product: q.product })),
      diagnostics: bomDiagnostics, quoteMode,
      planDeviceCounts: linkedPlan?.device_counts ?? null,
    });
  }, [bomItems, manualBomItems, deviceCounts, siteInfo, products, deviceTypes, allRules, templateId, kitComponents, templateSupply, elecDoingRoughIn, elecDoingFitOff, isInterstate, electricianCost, labourTimings, kitQuestions, bomDiagnostics, quoteMode, linkedPlan]);
  const lintBlocking = useMemo(() => blockingFindings(lintFindings, lintOverrides), [lintFindings, lintOverrides]);

  async function handleSave() {
    // Both modes now write the real labourData to quote.labour_data.
    // Manual quotes that haven't visited the Labour step still get their
    // legacy manualLabourData saved as a fallback.
    const effectiveLabourData = labourData ?? (quoteMode === "manual" ? manualLabourData : null);
    if (!summary || !effectiveLabourData) return;

    // Manual progress quotes bill the entered PP1/PP2 amounts — at least one
    // must be set or there's nothing to invoice.
    if (isManualProgress && manualPp1Num + manualPp2Num <= 0) {
      toast("Enter the PP1 and/or PP2 amount for this progress quote", "error");
      return;
    }
    if (pp1OverrideOn && pp1OverrideError) {
      toast(pp1OverrideError, "error");
      return;
    }
    if (priceOverrideOn && priceOverrideError) {
      toast(priceOverrideError, "error");
      return;
    }

    setSaving(true);

    const { data: { user } } = await supabase.auth.getUser();

    const quotePayload = {
      customer_id: customerId || null,
      site_id: siteId || null,
      client_name: selectedCustomer?.name || clientName,
      site_name: siteName,
      site_address: siteAddress || null,
      site_sqm: siteInfo.site_sqm || null,
      door_count: siteInfo.door_count || 0,
      external_camera_count: siteInfo.external_camera_count || 0,
      concrete_mount_black: siteInfo.concrete_mount_black || 0,
      concrete_mount_white: siteInfo.concrete_mount_white || 0,
      cardio_count: siteInfo.cardio_count || 0,
      tv_count: siteInfo.tv_count || 0,
      ceiling_tv_count: siteInfo.ceiling_tv_count || 0,
      wall_tv_mount_count: siteInfo.wall_tv_mount_count || 0,
      ceiling_tv_mount_count: siteInfo.ceiling_tv_mount_count || 0,
      separate_studio_zone: siteInfo.separate_studio_zone || false,
      mag_lock_glass: siteInfo.mag_lock_glass || 0,
      reed_switch_uncabled: siteInfo.reed_switch_uncabled || 0,
      device_counts: deviceCounts,
      labour_data: {
        ...effectiveLabourData,
        // Persist the user's labour-line deletions so regen doesn't
        // resurrect them next time the quote is edited.
        deleted_labour_keys: Array.from(deletedLabourKeys),
        ...(quoteMode === "manual"
          ? { scope_of_works: manualScope, ongoing_costs: manualOngoingCosts, quote_mode: "manual", manual_labour_lines: manualLabourLines }
          : { quote_mode: "plan" }),
      },
      discount_percent: discountPercent,
      electrician_cost: electricianCost || 0,
      electrician_rough_in_cost: elecRoughInCost || 0,
      electrician_fit_off_cost: elecFitOffCost || 0,
      elec_doing_rough_in: elecDoingRoughIn,
      elec_doing_fit_off: elecDoingFitOff,
      // Persisted so the elec markup (1.3x QLD vs 2x interstate) doesn't flip
      // when the quote is reopened — siteInfo.state isn't stored on quotes,
      // so without this the edit page would silently reset to 30% markup.
      is_interstate: isInterstate,
      // Priced subcontractor scope — null when nothing is entered so old quotes stay untouched.
      subcontract: hasSubcontract(subcontract) ? subcontract : null,
      // Top-level quote_mode column so the edit loader can route saved line
      // items into the right bucket (manualBomItems vs bomItems) without
      // having to crack open labour_data.
      quote_mode: quoteMode,
      kit_answers: kitAnswers,
      interview: interview,
      lint_findings: lintFindings,
      lint_overrides: lintOverrides,
      lint_checked_at: new Date().toISOString(),
      quote_type: quoteType,
      template_id: quoteMode === "manual" ? null : templateId,
      pricing_snapshot: {
        ...summary,
        ...(quoteMode === "manual" ? { scope_of_works: manualScope, quote_mode: "manual" } : { quote_mode: "plan" }),
        // Manual progress quotes: the entered PP1/PP2 amounts drive the PP1
        // (on accept) and PP2 (on completion) invoices — override the
        // cost/sell-derived split so create-from-quote + auto-pp2 bill these.
        ...(isManualProgress
          ? {
              pp1: { ...(summary.pp1 ?? {}), total: manualPp1Num },
              pp2: { ...(summary.pp2 ?? {}), total: manualPp2Num },
              totalExGST: manualPp1Num + manualPp2Num,
              gst: (manualPp1Num + manualPp2Num) * 0.1,
              totalIncGST: (manualPp1Num + manualPp2Num) * 1.1,
            }
          : {}),
        // Plan progress quotes with PP1 set by hand: PP2 = total − PP1 and the
        // totals are untouched. `split` records it so the quote page can show
        // the adjustment against the cost split and the edit page can reload it.
        ...(pp1OverrideValid
          ? {
              pp1: { ...summary.pp1, total: pp1OverrideNum },
              pp2: { ...summary.pp2, total: Math.round((totalForSplit - pp1OverrideNum) * 100) / 100 },
              split: {
                mode: "manual" as const,
                pp1ExGST: pp1OverrideNum,
                costPp1: summary.pp1.total,
                adjustment: Math.round((pp1OverrideNum - summary.pp1.total) * 100) / 100,
              },
            }
          : { split: { mode: "cost" as const } }),
      },
      expires_at: new Date(Date.now() + (billingSettings?.quote_validity_days ?? 30) * 86400000).toISOString(),
    };

    let quoteId: string;

    if (isEditing && existingQuote) {
      // UPDATE existing quote
      const { error } = await supabase.from("quotes").update(quotePayload).eq("id", existingQuote.quoteId);
      if (error) {
        toast(error.message, "error");
        setSaving(false);
        return;
      }
      quoteId = existingQuote.quoteId;

      // Replace line items and extras
      await supabase.from("quote_line_items").delete().eq("quote_id", quoteId);
      await supabase.from("quote_extras").delete().eq("quote_id", quoteId);
    } else {
      // INSERT new quote. Ref is CF-{year}-{NNNN} where NNNN is the next
      // number for the current year. We look up MAX(NNNN) for this year's
      // existing refs rather than using count(*), which was broken (not
      // year-scoped, and susceptible to deletes/concurrency).
      //
      // A UNIQUE constraint on quotes.ref catches any race collision — if
      // two users save at once, one gets 23505 and we retry with +1. We
      // cap retries at 5 to avoid infinite loops.
      const year = new Date().getFullYear();
      const refPrefix = `CF-${year}-`;

      const { data: yearQuotes, error: refErr } = await supabase
        .from("quotes")
        .select("ref")
        .like("ref", `${refPrefix}%`);
      if (refErr) {
        toast(refErr.message, "error");
        setSaving(false);
        return;
      }
      let nextNumber = 1;
      for (const q of yearQuotes ?? []) {
        const match = /-(\d+)$/.exec(q.ref ?? "");
        if (match) {
          const n = parseInt(match[1], 10);
          if (!Number.isNaN(n) && n >= nextNumber) nextNumber = n + 1;
        }
      }

      let newQuoteId: string | null = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        const candidate = `${refPrefix}${String(nextNumber).padStart(4, "0")}`;
        const { data: newQuote, error } = await supabase
          .from("quotes")
          .insert({
            ...quotePayload,
            ref: candidate,
            status: "draft",
            created_by: user?.id ?? null,
          })
          .select("id")
          .single();

        if (!error && newQuote) {
          newQuoteId = newQuote.id;
          break;
        }

        // 23505 = unique_violation — someone else grabbed this ref. Try next.
        const isUniqueViolation =
          error?.code === "23505" ||
          (error?.message ?? "").toLowerCase().includes("duplicate key");
        if (!isUniqueViolation) {
          toast(error?.message || "Failed to save", "error");
          setSaving(false);
          return;
        }
        nextNumber += 1;
      }

      if (!newQuoteId) {
        toast("Could not allocate a unique quote ref after 5 attempts", "error");
        setSaving(false);
        return;
      }
      quoteId = newQuoteId;
      // Staff suggestion 6B9C6180: PMs get a bell/email when a Snap Fitness
      // draft is created so the proposal isn't forgotten. The route decides
      // eligibility (template, draft, dedupe); fire-and-forget — never blocks
      // or fails the save.
      fetch(`/api/quotes/${newQuoteId}/proposal-ready`, { method: "POST" }).catch(() => {});
    }

    const lineItemsToSave = quoteMode === "manual" ? manualBomAsBomItems : bomItems;
    if (lineItemsToSave.length > 0) {
      await supabase.from("quote_line_items").insert(
        lineItemsToSave.map((item, i) => ({
          quote_id: quoteId, product_id: item.product_id,
          device_type_code: item.device_type_code, device_type_legend: item.device_type_legend,
          category: item.category, product_name: item.product_name,
          sku: item.sku, supplier: item.supplier, quantity: item.quantity,
          cost_price: item.cost_price, markup: item.markup, sell_price: item.sell_price,
          auto_added: item.auto_added, rule_description: item.rule_description,
          notes: item.notes, sort_order: i,
          customer_supplied: (item as { customer_supplied?: boolean }).customer_supplied ?? false,
          kit_parent_product_id: (item as { kit_parent_product_id?: string | null }).kit_parent_product_id ?? null,
        }))
      );
    }

    const activeExtras = extras.filter((e) => e.cost > 0 || e.sell > 0);
    if (activeExtras.length > 0) {
      await supabase.from("quote_extras").insert(
        activeExtras.map((e, i) => ({
          quote_id: quoteId, category: e.category,
          description: e.description, cost: e.cost, sell: e.sell, sort_order: i,
        }))
      );
    }

    // Link the plan to this quote
    if (selectedPlanId) {
      await supabase.from("plan_files").update({ quote_id: quoteId }).eq("id", selectedPlanId);
    }

    // Link to job and auto-transition status
    if (linkedJobId && !isEditing) {
      console.log(`[Auto-transition] Linking quote ${quoteId} to job ${linkedJobId}`);
      const { error: linkError } = await supabase.from("quotes").update({ job_id: linkedJobId }).eq("id", quoteId);
      if (linkError) console.error('[Auto-transition] Link error:', linkError);
      const result = await autoTransitionJobStatus(linkedJobId, "quote_created", supabase);
      console.log('[Auto-transition] Result:', result);
    }

    // Clear draft on successful save
    if (!isEditing) {
      try { localStorage.removeItem(DRAFT_KEY); } catch {}
    }

    toast(isEditing ? "Quote updated" : "Quote saved");
    router.push(isEditing ? `/quoting/${quoteId}` : "/quoting");
    router.refresh();
  }

  const devicesByCategory = useMemo(() => {
    const map = new Map<string, typeof DEVICE_TYPES>();
    for (const dt of DEVICE_TYPES) {
      const list = map.get(dt.category) ?? [];
      list.push(dt);
      map.set(dt.category, list);
    }
    return map;
  }, []);

  const bomByCategory = useMemo(() => {
    // Seed with the canonical category list first so every section is
    // always visible — even when empty. Mitchell needs a way to add Data
    // (or any other system) to a quote that started without it; without
    // the seed an empty category never renders and there's no "+ Product"
    // button to discover.
    const map = new Map<string, BOMItem[]>();
    for (const cat of PRODUCT_CATEGORIES) map.set(cat, []);
    for (const item of bomItems) {
      const list = map.get(item.category) ?? [];
      list.push(item);
      map.set(item.category, list);
    }
    return map;
  }, [bomItems]);

  // BOM per-category add/delete state
  const [bomAddCategory, setBomAddCategory] = useState<string | null>(null);
  const [bomAddSearch, setBomAddSearch] = useState("");

  const bomAddResults = useMemo(() => {
    if (!bomAddCategory) return [];
    const q = bomAddSearch.trim().toLowerCase();
    const pool = products.filter((p) => p.is_active);
    const sameCat = pool.filter((p) => (p.category ?? "").toLowerCase() === bomAddCategory.toLowerCase());
    const base = sameCat.length > 0 ? sameCat : pool;
    if (!q) return base.slice(0, 20);
    return base
      .filter(
        (p) =>
          (p.name ?? "").toLowerCase().includes(q) ||
          (p.sku ?? "").toLowerCase().includes(q) ||
          (p.supplier ?? "").toLowerCase().includes(q)
      )
      .slice(0, 20);
  }, [bomAddCategory, bomAddSearch, products]);

  function addProductToBom(product: Product, category: string) {
    setBomItems((prev) => {
      const existing = prev.find(
        (b) => b.product_id === product.id && b.category === category
      );
      if (existing) {
        return prev.map((b) =>
          b === existing ? { ...b, quantity: b.quantity + 1 } : b
        );
      }
      const newItem: BOMItem = {
        device_type_code: null,
        device_type_legend: null,
        category,
        product_id: product.id,
        product_name: product.name,
        sku: product.sku,
        supplier: product.supplier,
        quantity: 1,
        cost_price: product.cost_price,
        markup: product.markup,
        sell_price: product.sell_price,
        notes: "",
        auto_added: false,
        rule_description: null,
      };
      return [...prev, newItem];
    });
    setBomAddSearch("");
    setBomAddCategory(null);
  }

  function addCustomToBom(category: string) {
    const newItem: BOMItem = {
      device_type_code: null,
      device_type_legend: null,
      category,
      product_id: null,
      product_name: "",
      sku: "",
      supplier: "",
      quantity: 1,
      cost_price: 0,
      markup: 0,
      sell_price: 0,
      notes: "",
      auto_added: false,
      rule_description: null,
    };
    setBomItems((prev) => [...prev, newItem]);
    setBomAddCategory(null);
    setBomAddSearch("");
  }

  function deleteBomItem(target: BOMItem) {
    setBomItems((prev) => prev.filter((b) => b !== target));
  }

  function patchBomItem(target: BOMItem, patch: Partial<BOMItem>) {
    setBomItems((prev) => prev.map((b) => (b === target ? { ...b, ...patch } : b)));
  }

  // Electrician quotation panel — shared by plan mode (Extras step) and
  // manual mode (Labour step). Cost + 30% margin (2x interstate) flows into
  // the summary via calculateQuoteSummary in both modes.
  const elecMult = electricianMultiplier({ isInterstate, elecDoingRoughIn, elecDoingFitOff });

  // Subcontractor scope panel — shared by plan mode (Extras step) and manual
  // mode (Labour step), directly under the electrician panel. Cost = their
  // quoted ex-GST figure per section; sell defaults to cost + margin and
  // stays editable. Prints on the quote as "<label> — by <contractor>" with
  // its own total, after Centrefit's scope.
  const scTotals = subcontractTotals(subcontract);
  const updateSc = (patch: Partial<QuoteSubcontract>) => setSubcontract((prev) => ({ ...prev, ...patch }));
  const updateScLine = (id: string, patch: Partial<QuoteSubcontract["lines"][number]>) =>
    setSubcontract((prev) => ({ ...prev, lines: prev.lines.map((l) => (l.id === id ? { ...l, ...patch } : l)) }));
  const subcontractPanel = (
    <div className="mt-6">
      <div className="flex items-center gap-2 mb-2">
        <h3 className="text-sm font-semibold text-foreground">Subcontractor scope</h3>
        <span className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-indigo-500/10 text-indigo-400">Separate section &amp; price on the quote</span>
      </div>
      <p className="text-xs text-muted-foreground mb-3">
        Work another trade has quoted that we carry on this quote — e.g. the electrician&apos;s lighting and power. It prints after our scope under its own heading with its own total; our scope stays labelled as normal. Leave empty when not needed.
      </p>
      <div className="rounded-lg border border-border overflow-hidden">
        <div className="grid gap-3 sm:grid-cols-[1fr_1fr_110px] px-4 py-3 bg-muted/30 border-b border-border">
          <div>
            <label className="block text-[10px] font-medium text-muted-foreground uppercase mb-1">Contractor</label>
            <input type="text" value={subcontract.contractor} onChange={(e) => updateSc({ contractor: e.target.value })} placeholder="DWP Electrical"
              className="w-full rounded-md border border-border bg-input px-2 py-1 text-sm focus:border-primary focus:outline-none" />
          </div>
          <div>
            <label className="block text-[10px] font-medium text-muted-foreground uppercase mb-1">Section label</label>
            <input type="text" value={subcontract.label} onChange={(e) => updateSc({ label: e.target.value })} placeholder="Electrical & Lighting"
              className="w-full rounded-md border border-border bg-input px-2 py-1 text-sm focus:border-primary focus:outline-none" />
          </div>
          <div>
            <label className="block text-[10px] font-medium text-muted-foreground uppercase mb-1">Margin %</label>
            <input type="number" min="0" step="1" value={subcontract.marginPercent}
              onChange={(e) => {
                const m = parseFloat(e.target.value) || 0;
                setSubcontract((prev) => ({ ...prev, marginPercent: m, lines: prev.lines.map((l) => ({ ...l, sell: sellFromCost(l.cost, m) })) }));
              }}
              className="w-full rounded-md border border-border bg-input px-2 py-1 text-sm text-center font-mono focus:border-primary focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none" />
          </div>
        </div>
        <div className="hidden lg:grid grid-cols-[1fr_120px_120px_32px] gap-3 bg-muted/50 px-4 py-2 border-b border-border">
          <span className="text-xs font-medium text-muted-foreground">Their section</span>
          <span className="text-xs font-medium text-muted-foreground text-center">Their cost (ex GST)</span>
          <span className="text-xs font-medium text-muted-foreground text-center">Our sell (ex GST)</span>
          <span />
        </div>
        <div className="divide-y divide-border">
          {subcontract.lines.map((l) => (
            <div key={l.id} className="grid grid-cols-2 gap-3 lg:grid-cols-[1fr_120px_120px_32px] items-center px-4 py-2">
              <input type="text" value={l.name} onChange={(e) => updateScLine(l.id, { name: e.target.value })} placeholder="Lighting"
                className="col-span-2 lg:col-span-1 w-full rounded-md border border-border bg-input px-2 py-1 text-sm focus:border-primary focus:outline-none" />
              <div>
                <p className="lg:hidden text-[10px] text-muted-foreground mb-0.5">Their cost</p>
                <input type="number" min="0" step="0.01" value={l.cost || ""} placeholder="$0"
                  onChange={(e) => { const c = parseFloat(e.target.value) || 0; updateScLine(l.id, { cost: c, sell: sellFromCost(c, subcontract.marginPercent) }); }}
                  className="w-full rounded-md border border-border bg-input px-2 py-1 text-sm text-center font-mono focus:border-primary focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none" />
              </div>
              <div>
                <p className="lg:hidden text-[10px] text-muted-foreground mb-0.5">Our sell</p>
                <input type="number" min="0" step="0.01" value={l.sell || ""} placeholder="$0"
                  onChange={(e) => updateScLine(l.id, { sell: parseFloat(e.target.value) || 0 })}
                  className="w-full rounded-md border border-border bg-input px-2 py-1 text-sm text-center font-mono focus:border-primary focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none" />
              </div>
              <button type="button" onClick={() => setSubcontract((prev) => ({ ...prev, lines: prev.lines.filter((x) => x.id !== l.id) }))}
                className="text-muted-foreground hover:text-destructive text-sm" title="Remove">✕</button>
            </div>
          ))}
        </div>
        <div className="flex items-center justify-between px-4 py-2.5 bg-muted/30 border-t border-border">
          <button type="button"
            onClick={() => setSubcontract((prev) => ({ ...prev, lines: [...prev.lines, { id: `sc_${Math.random().toString(36).slice(2, 8)}`, name: "", cost: 0, sell: 0 }] }))}
            className="rounded-md border border-primary/30 bg-primary/5 px-2 py-1 text-[11px] text-primary hover:bg-primary/10 transition-colors">
            + Add their section
          </button>
          {subcontract.lines.length > 0 && (
            <span className="text-xs font-mono">
              <span className="text-muted-foreground">Cost ${fmt(scTotals.cost)}</span>
              <span className="mx-2 text-muted-foreground">·</span>
              <span className="text-muted-foreground">Margin <span className="text-emerald-400">${fmt(scTotals.sell - scTotals.cost)}</span></span>
              <span className="mx-2 text-muted-foreground">·</span>
              <span className="font-semibold">Sell ${fmt(scTotals.sell)}</span>
            </span>
          )}
        </div>
        <div className="px-4 py-3 border-t border-border">
          <label className="block text-[10px] font-medium text-muted-foreground uppercase mb-1">Their inclusions (printed under their heading)</label>
          <textarea value={subcontract.inclusions} onChange={(e) => updateSc({ inclusions: e.target.value })} rows={6}
            placeholder={"Lighting\n- 25x downlights\n- 16x LED high bays\nPower\n- 20x double GPO"}
            className="w-full rounded-md border border-border bg-input px-2 py-1.5 text-sm font-mono focus:border-primary focus:outline-none" />
          <p className="mt-1 text-[10px] text-muted-foreground">One item per line. Lines starting with &quot;- &quot; print as bullets; other lines print as sub-headings.</p>
        </div>
      </div>
    </div>
  );

  const electricianPanel = (
    <div className="mt-6">
      <div className="flex items-center gap-2 mb-2">
        <h3 className="text-sm font-semibold text-foreground">Electrician</h3>
        {isInterstate && <span className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-500">REQUIRED — Interstate</span>}
      </div>
      <p className="text-xs text-muted-foreground mb-3">
        {isInterstate
          ? "Interstate job — electrician quote is mandatory. Cost is doubled (2x). Select what the electrician is covering below."
          : "Enter the electrician's quoted cost. Tick what they are covering — rough-in and/or fit-off strips our labour and materials for that phase and doubles their cost (same as interstate); a plain quotation gets a 30% margin."}
      </p>

      {/* Electrician scope toggles — QLD too since 23 Nov 2026 (sparkies doing our rough-ins) */}
      {(
        <div className="flex gap-4 mb-3">
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={elecDoingRoughIn} onChange={(e) => setElecDoingRoughIn(e.target.checked)}
              className="rounded border-border text-primary focus:ring-primary" />
            <span className="text-sm">Electrician doing Rough In</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={elecDoingFitOff} onChange={(e) => setElecDoingFitOff(e.target.checked)}
              className="rounded border-border text-primary focus:ring-primary" />
            <span className="text-sm">Electrician doing Fit Off</span>
          </label>
        </div>
      )}

      {/* Materials stripped from the BOM because the electrician supplies them */}
      {(elecDoingRoughIn || elecDoingFitOff) && quoteMode === "plan" && (() => {
        const stripped = rulesForTemplate(allRules, templateId, products)
          .filter((r) => isElecSupplied(r, { elecDoingRoughIn, elecDoingFitOff }));
        if (stripped.length === 0) return null;
        const names = Array.from(new Set(stripped.map((r) => r.auto_add_product_name).filter(Boolean)));
        return (
          <div className="rounded-lg border border-border bg-muted/30 px-4 py-3 mb-3">
            <p className="text-xs text-muted-foreground">
              <span className="font-medium text-foreground">Removed from BOM — electrician supplies:</span> {names.join(", ")}
            </p>
          </div>
        );
      })()}

      {(isInterstate || elecDoingRoughIn || elecDoingFitOff) && electricianCost === 0 && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 px-4 py-3 mb-3">
          <p className="text-xs text-amber-500 font-medium">
            {isInterstate ? "Electrician quote is required for interstate jobs. Enter the cost below." : "Our rough-in / fit-off labour has been stripped — enter the electrician's quoted cost below."}
          </p>
        </div>
      )}

      <div className="rounded-lg border border-border overflow-hidden">
        <div className="hidden lg:grid grid-cols-[1fr_120px_120px] gap-3 bg-muted/50 px-4 py-2.5 border-b border-border">
          <span className="text-xs font-medium text-muted-foreground">Electrician quotation (ex GST) — split as they will invoice it</span>
          <span className="text-xs font-medium text-muted-foreground text-center">Cost</span>
          <span className="text-xs font-medium text-muted-foreground text-center">Sell ({elecMult === 2 ? "2x" : "+ 30%"})</span>
        </div>
        <div className="divide-y divide-border">
          {([
            { key: "ri", label: "Rough In", hint: "Cabling, conduits, draw wires", value: elecRoughInCost, set: setElecRoughInCost },
            { key: "fo", label: "Fit Off", hint: "Field plates, terminations, power to the rack", value: elecFitOffCost, set: setElecFitOffCost },
            { key: "other", label: "Other electrical", hint: "Anything not invoiced as rough-in or fit-off", value: elecOtherCost, set: setElecOtherCost },
          ] as const).map((row) => (
            <div key={row.key} className="grid grid-cols-2 gap-3 lg:grid-cols-[1fr_120px_120px] items-center px-4 py-2.5">
              <div className="col-span-2 lg:col-span-1">
                <span className="text-sm">{row.label}</span>
                <span className="ml-2 text-[11px] text-muted-foreground">{row.hint}</span>
              </div>
              <div>
                <p className="lg:hidden text-[10px] text-muted-foreground mb-0.5">Cost</p>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={row.value || ""}
                  onChange={(e) => row.set(parseFloat(e.target.value) || 0)}
                  placeholder="$0"
                  className="w-full rounded-md border border-border bg-input px-2 py-1 text-sm text-center font-mono focus:border-primary focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                />
              </div>
              <div>
                <p className="lg:hidden text-[10px] text-muted-foreground mb-0.5">Sell ({elecMult === 2 ? "2x" : "+ 30%"})</p>
                <span className="block text-sm font-mono text-center text-muted-foreground">
                  ${fmt(Math.round(row.value * elecMult * 100) / 100)}
                </span>
              </div>
            </div>
          ))}
        </div>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-[1fr_120px_120px] items-center px-4 py-2.5 bg-muted/30 border-t border-border">
          <span className="text-sm font-medium col-span-2 lg:col-span-1">Electrician total</span>
          <span className="block text-sm font-mono text-center font-medium">${fmt(electricianCost)}</span>
          <span className="block text-sm font-mono text-center font-medium">${fmt(Math.round(electricianCost * elecMult * 100) / 100)}</span>
        </div>
      </div>
    </div>
  );

  return (
    <div>
      {/* Draft resume banner */}
      {showDraftBanner && (
        <div className="mb-4 flex items-center justify-between rounded-lg border border-primary/30 bg-primary/5 px-4 py-3">
          <p className="text-sm">You have an unsaved draft. Resume where you left off?</p>
          <div className="flex gap-2">
            <button onClick={resumeDraft} className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 transition-colors">Resume</button>
            <button onClick={discardDraft} className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground hover:bg-accent transition-colors">Discard</button>
          </div>
        </div>
      )}

      {/* Step indicator — manual mode hides "Rules" (no rules apply) and
          renames "Extras" to "Scope" (the SoW textbox replaces the freight/
          electrician extras editor). Indices use the canonical STEPS values
          so existing `step === N` renders keep working. */}
      <div className="flex gap-1 mb-6">
        {(quoteMode === "manual" ? STEPS_MANUAL_DISPLAY : STEPS.map((label, idx) => ({ idx, label }))).map(({ idx, label }, i) => (
          <button key={label} onClick={() => enterStep(idx)} className={`flex-1 rounded-md py-2 text-xs font-medium transition-colors ${idx === step ? "bg-primary text-primary-foreground" : idx < step ? "bg-primary/20 text-primary" : "bg-muted text-muted-foreground"}`}>
            {i + 1}. {label}
          </button>
        ))}
      </div>

      {/* STEP 1: CLIENT */}
      {step === 0 && (
        <div className="space-y-4 max-w-2xl">
          {/* Link to Job — mandatory. Customer + site are derived from the job. */}
          <div>
            <label className="block text-xs font-medium text-muted-foreground mb-1">
              Link to Job <span className="text-destructive">*</span>
            </label>
            <JobPicker jobs={jobs} value={linkedJobId} onChange={setLinkedJobId} inputClassName={inputClass} />
            {!linkedJobId && (
              <p className="text-[11px] text-muted-foreground mt-1">
                Quotes must be attached to a job. Customer and site details come from the job — to change them, edit the job's customer or site directly.
              </p>
            )}
          </div>

          {/* Quote Mode Toggle */}
          <div>
            <label className="block text-xs font-medium text-muted-foreground mb-2">Quote Mode</label>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setQuoteMode("plan")}
                className={`flex-1 rounded-lg border-2 p-3 text-left transition-colors ${quoteMode === "plan" ? "border-primary bg-primary/5" : "border-border hover:border-muted-foreground"}`}
              >
                <p className="text-sm font-medium">Plan-Based Quote</p>
                <p className="text-[11px] text-muted-foreground mt-0.5">Auto-generate BOM and labour from device counts</p>
              </button>
              <button
                type="button"
                onClick={() => setQuoteMode("manual")}
                className={`flex-1 rounded-lg border-2 p-3 text-left transition-colors ${quoteMode === "manual" ? "border-primary bg-primary/5" : "border-border hover:border-muted-foreground"}`}
              >
                <p className="text-sm font-medium">Manual Quote</p>
                <p className="text-[11px] text-muted-foreground mt-0.5">Manually select products and set labour hours</p>
              </button>
            </div>
          </div>

          {/* Quote Type */}
          <div>
            <label className="block text-xs font-medium text-muted-foreground mb-2">Quote Type</label>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setQuoteType("full")}
                className={`flex-1 rounded-lg border-2 p-3 text-left transition-colors ${quoteType === "full" ? "border-primary bg-primary/5" : "border-border hover:border-muted-foreground"}`}
              >
                <p className="text-sm font-medium">Full Quote</p>
                <p className="text-[11px] text-muted-foreground mt-0.5">Single payment — total price invoiced at once</p>
              </button>
              <button
                type="button"
                onClick={() => setQuoteType("progress")}
                className={`flex-1 rounded-lg border-2 p-3 text-left transition-colors ${quoteType === "progress" ? "border-primary bg-primary/5" : "border-border hover:border-muted-foreground"}`}
              >
                <p className="text-sm font-medium">Progress Payments</p>
                <p className="text-[11px] text-muted-foreground mt-0.5">PP1 on acceptance, PP2 on completion</p>
              </button>
            </div>
          </div>

          {/* Template selection — applies the chosen ruleset to this quote's BOM. Plan mode only. */}
          {quoteMode === "plan" && templates.length > 0 && (() => {
            const activeTpl = templates.find((t) => t.id === templateId);
            const ruleCount = templateId
              ? allRules.filter((r) => r.template_id === templateId && r.is_active).length
              : 0;
            return (
              <div>
                <label className="block text-xs font-medium text-muted-foreground mb-1">
                  Rule template
                  <span className="ml-1 text-muted-foreground/60">— which ruleset builds the BOM for this quote</span>
                </label>
                <select
                  value={templateId ?? ""}
                  onChange={(e) => {
                    const newId = e.target.value || null;
                    if (bomGenerated && newId !== templateId) {
                      if (!confirm("Changing the template will regenerate the BOM next time you enter the BOM step. Custom edits to BOM lines may be lost. Continue?")) return;
                      setBomGenerated(false);
                      setBomItems([]);
                    }
                    setTemplateId(newId);
                  }}
                  className={inputClass}
                >
                  {templates.map((tpl) => (
                    <option key={tpl.id} value={tpl.id}>
                      {tpl.name}{tpl.is_default ? " (default)" : ""}
                    </option>
                  ))}
                </select>
                {activeTpl && (
                  <p className="text-[11px] text-muted-foreground mt-1">
                    {activeTpl.description ? `${activeTpl.description} · ` : ""}
                    <span className="font-mono tabular-nums">{ruleCount}</span> active rule{ruleCount === 1 ? "" : "s"}
                  </p>
                )}
              </div>
            );
          })()}

          {/* Plan Selection — plan mode only */}
          {quoteMode === "plan" && (
          <div>
            <label className="block text-xs font-medium text-muted-foreground mb-1">Start From</label>
            {plans.length > 0 ? (
              <div className="flex gap-2">
                <select value={selectedPlanId} onChange={(e) => selectPlan(e.target.value)} className={`${inputClass} flex-1`}>
                  <option value="">Standalone quote (no plan)</option>
                  {plans.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} — {new Date(p.created_at).toLocaleDateString("en-AU")}
                    </option>
                  ))}
                </select>
                <input ref={planImportRef} type="file" accept=".cfq,.json" className="hidden" onChange={handlePlanImport} />
                <button
                  onClick={() => planImportRef.current?.click()}
                  className="shrink-0 rounded-md border border-border px-3 py-2 text-xs text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                >
                  Upload .cfq
                </button>
              </div>
            ) : (
              <div className="flex gap-2">
                <div className="flex-1 rounded-md border border-border bg-card px-3 py-2 text-sm text-muted-foreground">
                  No plans available — standalone quote
                </div>
                <input ref={planImportRef} type="file" accept=".cfq,.json" className="hidden" onChange={handlePlanImport} />
                <button
                  onClick={() => planImportRef.current?.click()}
                  className="shrink-0 rounded-md border border-border px-3 py-2 text-xs text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                >
                  Upload .cfq
                </button>
              </div>
            )}
          </div>
          )}

          <h3 className="text-sm font-semibold mt-6">Site Info</h3>
          <p className="text-xs text-muted-foreground -mt-2">Used by dependency rules for ancillary products.</p>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            {([["site_sqm","Site Area (sqm)"],["door_count","Door Count"],["external_camera_count","External Cameras"],["concrete_mount_black","Concrete Mounts (Black)"],["concrete_mount_white","Concrete Mounts (White)"],["cardio_count","Cardio Machines"],["tv_count","Wall TVs"],["ceiling_tv_count","Ceiling TVs"],["wall_tv_mount_count","Wall TV Mounts"],["ceiling_tv_mount_count","Ceiling TV Mounts"],["mag_lock_glass","Glass-Door Mag Locks"]] as [keyof SiteInfo, string][]).map(([field, label]) => (
              <div key={field}>
                <label className="block text-xs font-medium text-muted-foreground mb-1">{label}</label>
                <input type="number" min="0" value={(siteInfo[field] as number) || ""} onChange={(e) => setSI(field, parseInt(e.target.value) || 0)} className={inputClass} />
              </div>
            ))}
          </div>
          <label className="flex items-center gap-2 text-sm mt-2">
            <button type="button" onClick={() => setSI("separate_studio_zone", !siteInfo.separate_studio_zone)} className={`relative h-5 w-9 rounded-full transition-colors ${siteInfo.separate_studio_zone ? "bg-primary" : "bg-muted"}`}>
              <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white transition-transform ${siteInfo.separate_studio_zone ? "left-[18px]" : "left-0.5"}`} />
            </button>
            Separate Studio Zone
          </label>
        </div>
      )}

      {/* STEP 2: DEVICES */}
      {step === 1 && (
        <div className="space-y-6 max-w-3xl">
          {quoteMode === "manual" ? (
            <div className="rounded-lg border border-primary/20 bg-primary/5 px-4 py-3">
              <p className="text-sm text-primary">Rules don't apply to manual quotes — click Next to continue.</p>
            </div>
          ) : (() => {
            const universalRules = allRules.filter((r) => r.is_universal && r.is_active && r.auto_add_product_id);
            const templateRules = allRules.filter((r) => !r.is_universal && r.template_id === templateId && r.is_active && r.auto_add_product_id);
            const activeTpl = templates.find((t) => t.id === templateId);
            const countRows = deviceTypes
              .filter((d) => d.is_active && ((deviceCounts[d.code] || 0) > 0 || (countBaseline[d.code] || 0) > 0))
              .sort((a, b) => (a.category ?? "").localeCompare(b.category ?? "") || a.legend.localeCompare(b.legend));
            const addable = deviceTypes.filter((d) => d.is_active && !countRows.some((r) => r.code === d.code));
            return (
              <>
                {/* Device counts — the plan's counts, editable per device. On a
                    saved quote each change nets only its own difference onto the
                    BOM via Apply; nothing else on the quote moves. */}
                <div className="rounded-lg border border-border bg-card">
                  <div className="flex items-center justify-between gap-3 px-4 py-2.5 border-b border-border">
                    <div>
                      <h3 className="text-sm font-semibold">Device counts</h3>
                      <p className="text-[11px] text-muted-foreground">
                        {isEditing
                          ? "Change a count, then Apply — only that device's lines move. Everything else on the quote stays as saved."
                          : "From the plan. Edit here and the BOM regenerates on the next step."}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {linkedPlan && planDrift.length > 0 && (
                        <button type="button" onClick={reloadFromPlan} title={planDrift.map((d) => `${d.legend}: plan ${d.plan}, quote ${d.quote}`).join("\n")} className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-300 hover:bg-amber-500/20 transition-colors">
                        Reload counts from plan ({planDrift.length} differ)
                        </button>
                      )}
                      {isEditing && changedDeviceCodes.length > 1 && (
                        <button type="button" onClick={() => applyDeviceChanges(changedDeviceCodes)} className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 transition-colors">
                          Apply all ({changedDeviceCodes.length})
                        </button>
                      )}
                    </div>
                  </div>
                  {linkedPlan && planDrift.length > 0 && (
                    <div className="border-b border-amber-500/30 bg-amber-500/5 px-4 py-2 text-[11px] text-amber-200/90">
                      Plan {linkedPlan.revision ? `Rev ${linkedPlan.revision} ` : ""}{linkedPlan.updated_at ? `saved ${new Date(linkedPlan.updated_at).toLocaleString("en-AU", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })} ` : ""}differs from this quote:{" "}
                      {planDrift.slice(0, 6).map((d) => `${d.legend} plan ${d.plan} / quote ${d.quote}`).join(" · ")}{planDrift.length > 6 ? ` · +${planDrift.length - 6} more` : ""}
                    </div>
                  )}
                  <div className="divide-y divide-border">
                    {countRows.length === 0 && (
                      <p className="px-4 py-3 text-xs text-muted-foreground">No device counts on this quote yet.</p>
                    )}
                    {countRows.map((d) => {
                      const cur = deviceCounts[d.code] || 0;
                      const base = countBaseline[d.code] || 0;
                      const changed = isEditing && cur !== base;
                      return (
                        <div key={d.code} className="grid grid-cols-[1fr_auto_auto] items-center gap-3 px-4 py-2">
                          <div className="min-w-0">
                            <p className="text-sm truncate">{d.legend}</p>
                            <p className="text-[11px] font-mono text-muted-foreground">{d.code}{d.category ? ` · ${d.category}` : ""}{d.count_only ? " · count only" : ""}</p>
                          </div>
                          <div className="flex items-center gap-2">
                            {changed && <span className="text-[11px] font-mono text-muted-foreground">was {base}</span>}
                            <input
                              type="number"
                              min={0}
                              value={cur}
                              onChange={(e) => setDC(d.code, parseInt(e.target.value, 10) || 0)}
                              className={`w-20 rounded-md border bg-input px-2 py-1 text-sm font-mono text-right focus:border-primary focus:outline-none ${changed ? "border-primary" : "border-border"}`}
                            />
                          </div>
                          <div className="w-16 text-right">
                            {changed && (
                              <button type="button" onClick={() => applyDeviceChanges([d.code])} className="rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90 transition-colors">
                                Apply
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  {addable.length > 0 && (
                    <div className="px-4 py-2 border-t border-border">
                      <select
                        value=""
                        onChange={(e) => { if (e.target.value) setDC(e.target.value, 1); }}
                        className="rounded-md border border-border bg-input px-2 py-1 text-xs text-muted-foreground focus:border-primary focus:outline-none"
                      >
                        <option value="">+ Add a device type…</option>
                        {addable.map((d) => <option key={d.code} value={d.code}>{d.legend} ({d.code})</option>)}
                      </select>
                    </div>
                  )}
                </div>

                {/* Active template card */}
                <div className="rounded-lg border border-border bg-card p-4">
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <p className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">Active template</p>
                      <h3 className="text-base font-semibold mt-1">{activeTpl?.name ?? "(none selected)"}</h3>
                      {activeTpl?.description && (
                        <p className="text-xs text-muted-foreground mt-1">{activeTpl.description}</p>
                      )}
                    </div>
                    <div className="text-right shrink-0">
                      <p className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">Will fire</p>
                      <p className="text-2xl font-bold font-mono mt-1">{universalRules.length + templateRules.length}</p>
                      <p className="text-[11px] text-muted-foreground">{universalRules.length} universal · {templateRules.length} template</p>
                    </div>
                  </div>
                  <p className="text-xs text-muted-foreground mt-3">
                    These rules fire when generating the BOM. Change the template on the previous step, or <a href="/settings/rules" target="_blank" rel="noopener" className="text-primary hover:underline">manage rules in Settings</a>.
                  </p>
                </div>

                {/* Universal Rules */}
                <div>
                  <div className="flex items-baseline justify-between gap-2 mb-2">
                    <div className="flex items-baseline gap-2">
                      <h3 className="text-sm font-semibold">Universal rules</h3>
                      <span className="text-xs text-muted-foreground">— fire on every quote regardless of template</span>
                    </div>
                    <span className="text-xs font-mono text-muted-foreground">{universalRules.length}</span>
                  </div>
                  {universalRules.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-border bg-card/30 px-4 py-3 text-xs text-muted-foreground">
                      No universal rules yet. Promote a rule to universal in <a href="/settings/rules" target="_blank" rel="noopener" className="text-primary hover:underline">Settings → Rules</a> to fire it on every quote.
                    </div>
                  ) : (
                    <div className="rounded-lg border border-border bg-card divide-y divide-border">
                      {universalRules.map((r) => {
                        const product = rawProducts.find((p) => p.id === r.auto_add_product_id);
                        return (
                          <div key={r.id} className="px-4 py-2.5 flex items-center justify-between gap-3">
                            <div className="min-w-0">
                              <p className="text-sm font-medium truncate">{r.description}</p>
                              {product && (
                                <p className="text-[11px] text-muted-foreground font-mono truncate">→ {product.name} <span className="opacity-60">({product.sku})</span></p>
                              )}
                            </div>
                            <span className="shrink-0 rounded bg-amber-500/10 text-amber-400 px-1.5 py-0.5 text-[10px] uppercase tracking-wider font-semibold border border-amber-500/20">universal</span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Template Rules */}
                <div>
                  <div className="flex items-baseline justify-between gap-2 mb-2">
                    <div className="flex items-baseline gap-2">
                      <h3 className="text-sm font-semibold">{activeTpl?.name ?? "Template"} rules</h3>
                      <span className="text-xs text-muted-foreground">— only fire on {activeTpl?.name ?? "this template"} quotes</span>
                    </div>
                    <span className="text-xs font-mono text-muted-foreground">{templateRules.length}</span>
                  </div>
                  {templateRules.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-border bg-card/30 px-4 py-3 text-xs text-muted-foreground">
                      {activeTpl?.slug === "default"
                        ? <>This is the empty <strong>Default</strong> template — only universal rules apply.</>
                        : <>No rules in this template yet. Add them in <a href="/settings/rules" target="_blank" rel="noopener" className="text-primary hover:underline">Settings → Rules</a>.</>}
                    </div>
                  ) : (
                    <div className="rounded-lg border border-border bg-card divide-y divide-border">
                      {templateRules.map((r) => {
                        const product = rawProducts.find((p) => p.id === r.auto_add_product_id);
                        return (
                          <div key={r.id} className="px-4 py-2.5">
                            <p className="text-sm font-medium">{r.description}</p>
                            {product && (
                              <p className="text-[11px] text-muted-foreground font-mono">→ {product.name} <span className="opacity-60">({product.sku})</span></p>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </>
            );
          })()}
        </div>
      )}

      {/* STEP 3: BOM */}
      {step === 2 && (
        <div>
          {quoteMode === "manual" ? (
            <>
              {/* Manual BOM — Product search */}
              <div className="relative mb-4">
                <label className="block text-xs font-medium text-muted-foreground mb-1">Search Products</label>
                <input
                  type="text"
                  value={manualBomSearch}
                  onChange={(e) => setManualBomSearch(e.target.value)}
                  placeholder="Search by product name or SKU..."
                  className={inputClass}
                />
                {manualBomSearchResults.length > 0 && (
                  <div className="absolute left-0 right-0 top-full z-50 mt-1 max-h-64 overflow-y-auto rounded-lg border border-border bg-card shadow-xl">
                    {manualBomSearchResults.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => {
                          const kit = manualKitLines(p, 1, kitAnswers);
                          setManualBomItems((prev) => {
                            const existing = prev.find((b) => b.product_id === p.id);
                            const base = existing
                              ? prev.map((b) => b.product_id === p.id ? { ...b, quantity: b.quantity + 1 } : b)
                              : [...prev, { product_id: p.id, product_name: p.name, sku: p.sku, category: p.category, supplier: p.supplier, quantity: 1, cost_price: p.cost_price, sell_price: p.sell_price, isCustom: false }];
                            // kit parts ADD (one more panel = one more set)
                            const out = [...base];
                            for (const l of kit.lines) {
                              const same = out.find((b) => b.product_id === l.product_id && b.fromKit === l.fromKit);
                              if (same) same.quantity += l.quantity; else out.push(l);
                            }
                            return out;
                          });
                          if (kit.questions.length) setKitQuestions((prev) => [...prev.filter((q) => !kit.questions.some((n) => n.component.id === q.component.id)), ...kit.questions]);
                          if (kit.lines.length) toast(`${p.name}: added ${kit.lines.length} kit part${kit.lines.length === 1 ? "" : "s"}`);
                          setManualBomSearch("");
                        }}
                        className="flex w-full items-center justify-between px-3 py-2.5 text-left text-sm hover:bg-accent transition-colors border-b border-border last:border-0"
                      >
                        <div>
                          <span className="font-medium">{p.name}</span>
                          <span className="ml-2 text-[11px] text-muted-foreground font-mono">{p.sku}</span>
                          <span className="block text-[11px] text-muted-foreground">{p.category} · {p.supplier}</span>
                        </div>
                        <span className="text-xs font-mono text-muted-foreground">${fmt(p.sell_price)}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <KitQuestions questions={kitQuestions} onAnswer={(id, val) => {
                const next = { ...kitAnswers, [id]: val }; setKitAnswers(next);
                const q = kitQuestions.find((x) => x.component.id === id);
                setKitQuestions((prev) => prev.filter((x) => x.component.id !== id));
                if (val && q) setManualBomItems((prev) => [...prev, { product_id: q.product.id, product_name: q.product.name, sku: q.product.sku, category: q.product.category, supplier: q.product.supplier, quantity: q.kit.quantity * Number(q.component.qty_value || 1), cost_price: q.product.cost_price, sell_price: q.product.sell_price, isCustom: false, fromKit: q.kit.product_name }]);
              }} />

              {/* Add Custom Item button */}
              <div className="mb-4">
                <button
                  type="button"
                  onClick={() => setManualBomItems((prev) => [...prev, { product_id: null, product_name: "", sku: "", category: "", supplier: "", quantity: 1, cost_price: 0, sell_price: 0, isCustom: true }])}
                  className="rounded-md border border-dashed border-border px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                >
                  + Add Custom Item
                </button>
              </div>

              {/* Manual BOM totals */}
              <div className="grid grid-cols-3 gap-3 mb-6">
                <div className="rounded-lg border border-border bg-card p-4 text-center">
                  <p className="text-[10px] font-medium text-muted-foreground uppercase">Total Cost</p>
                  <p className="text-lg font-bold font-mono mt-1">${fmt(manualBomTotals.totalCost)}</p>
                </div>
                <div className="rounded-lg border border-border bg-card p-4 text-center">
                  <p className="text-[10px] font-medium text-muted-foreground uppercase">Total Sell</p>
                  <p className="text-lg font-bold font-mono mt-1">${fmt(manualBomTotals.totalSell)}</p>
                </div>
                <div className="rounded-lg border border-border bg-card p-4 text-center">
                  <p className="text-[10px] font-medium text-muted-foreground uppercase">Profit</p>
                  <p className="text-lg font-bold font-mono text-emerald-400 mt-1">${fmt(manualBomTotals.totalProfit)}</p>
                </div>
              </div>

              {/* Manual BOM table */}
              {manualBomItems.length > 0 && (
                <div className="rounded-lg border border-border overflow-hidden">
                  <div className="hidden lg:grid grid-cols-[1fr_70px_90px_90px_100px_40px] gap-2 bg-muted/50 px-4 py-2.5 border-b border-border">
                    <span className="text-xs font-medium text-muted-foreground">Product</span>
                    <span className="text-xs font-medium text-muted-foreground text-center">Qty</span>
                    <span className="text-xs font-medium text-muted-foreground text-center">Cost</span>
                    <span className="text-xs font-medium text-muted-foreground text-center">Sell</span>
                    <span className="text-xs font-medium text-muted-foreground text-right">Total</span>
                    <span></span>
                  </div>
                  <div className="divide-y divide-border">
                    {manualBomItems.map((item, i) => (
                      <div key={i} className="grid grid-cols-3 gap-2 lg:grid-cols-[1fr_70px_90px_90px_100px_40px] items-center px-4 py-2.5">
                        <div className="min-w-0 col-span-3 lg:col-span-1">
                          {item.isCustom ? (
                            <input
                              type="text"
                              value={item.product_name}
                              onChange={(e) => setManualBomItems((prev) => prev.map((b, bi) => bi === i ? { ...b, product_name: e.target.value } : b))}
                              placeholder="Custom item name"
                              className={`${inputClass} text-sm`}
                            />
                          ) : (
                            <div className="flex items-start gap-2">
                              {(() => {
                                const product = rawProducts.find((p) => p.id === item.product_id);
                                return product?.image_url ? (
                                  <img src={product.image_url} alt="" className="h-9 w-9 rounded border border-border object-contain bg-card shrink-0" />
                                ) : null;
                              })()}
                              <div className="min-w-0">
                                <p className="text-sm font-medium truncate">{item.product_name}</p>
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <p className="text-[11px] text-muted-foreground font-mono truncate">{item.sku}</p>
                                  {(() => {
                                    const product = rawProducts.find((p) => p.id === item.product_id);
                                    if (!product) return null;
                                    return (
                                      <>
                                        {product.scope_role ? (
                                          <span className="rounded bg-emerald-500/10 px-1 py-0.5 text-[9px] font-medium text-emerald-400" title="Scope role — drives SoW placement">{product.scope_role}</span>
                                        ) : (
                                          <a href={`/settings/products`} target="_blank" rel="noopener" className="rounded bg-amber-500/10 px-1 py-0.5 text-[9px] font-medium text-amber-400 hover:bg-amber-500/20 transition-colors" title="Missing scope role — click to tag">⚠ no scope</a>
                                        )}
                                        {product.labour_code ? (
                                          <span className="rounded bg-blue-500/10 px-1 py-0.5 text-[9px] font-medium text-blue-400" title="Labour code — drives labour calculation">{product.labour_code}</span>
                                        ) : (
                                          <a href={`/settings/products`} target="_blank" rel="noopener" className="rounded bg-amber-500/10 px-1 py-0.5 text-[9px] font-medium text-amber-400 hover:bg-amber-500/20 transition-colors" title="Missing labour code — click to tag">⚠ no labour</a>
                                        )}
                                      </>
                                    );
                                  })()}
                                </div>
                              </div>
                            </div>
                          )}
                        </div>
                        <div>
                          <p className="lg:hidden text-[10px] text-muted-foreground mb-0.5">Qty</p>
                          <input
                            type="number"
                            min="1"
                            value={item.quantity}
                            onChange={(e) => setManualBomItems((prev) => prev.map((b, bi) => bi === i ? { ...b, quantity: parseInt(e.target.value) || 1 } : b))}
                            className="w-full rounded-md border border-border bg-input px-2 py-1 text-sm text-center font-mono focus:border-primary focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                          />
                        </div>
                        <div>
                          <p className="lg:hidden text-[10px] text-muted-foreground mb-0.5">Cost</p>
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            value={item.cost_price || ""}
                            onChange={(e) => setManualBomItems((prev) => prev.map((b, bi) => bi === i ? { ...b, cost_price: parseFloat(e.target.value) || 0 } : b))}
                            placeholder="$0"
                            className="w-full rounded-md border border-border bg-input px-2 py-1 text-sm text-center font-mono focus:border-primary focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                          />
                        </div>
                        <div>
                          <p className="lg:hidden text-[10px] text-muted-foreground mb-0.5">Sell</p>
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            value={item.sell_price || ""}
                            onChange={(e) => setManualBomItems((prev) => prev.map((b, bi) => bi === i ? { ...b, sell_price: parseFloat(e.target.value) || 0 } : b))}
                            placeholder="$0"
                            className="w-full rounded-md border border-border bg-input px-2 py-1 text-sm text-center font-mono focus:border-primary focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                          />
                        </div>
                        <div className="col-span-2 lg:col-span-1 flex items-center justify-between lg:justify-end">
                          <span className="lg:hidden text-[10px] text-muted-foreground">Total</span>
                          <p className="text-sm font-mono font-medium text-right">${fmt(item.sell_price * item.quantity)}</p>
                        </div>
                        <button
                          type="button"
                          onClick={() => setManualBomItems((prev) => prev.filter((_, bi) => bi !== i))}
                          className="text-muted-foreground hover:text-red-400 transition-colors justify-self-end lg:justify-self-center"
                          title="Remove"
                        >
                          <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
                        </button>
                      </div>
                    ))}
                  </div>
                  {/* Totals row */}
                  <div className="flex items-center justify-between gap-2 lg:grid lg:grid-cols-[1fr_70px_90px_90px_100px_40px] px-4 py-2.5 bg-muted/30 border-t border-border">
                    <span className="text-xs font-medium text-muted-foreground">Total ({manualBomItems.length} items)</span>
                    <span className="hidden lg:block text-xs font-mono text-center">{manualBomTotals.itemCount}</span>
                    <span className="hidden lg:block text-xs font-mono text-center">${fmt(manualBomTotals.totalCost)}</span>
                    <span className="hidden lg:block text-xs font-mono text-center">${fmt(manualBomTotals.totalSell)}</span>
                    <span className="text-sm font-mono font-medium text-right">${fmt(manualBomTotals.totalSell)}</span>
                    <span className="hidden lg:block"></span>
                  </div>
                </div>
              )}

              {manualBomItems.length === 0 && (
                <div className="rounded-lg border border-dashed border-border bg-card/50 px-4 py-8 text-center">
                  <p className="text-sm text-muted-foreground">No items added yet. Search for products above or add a custom item.</p>
                </div>
              )}
            </>
          ) : (
            <>
              <div className="flex items-center justify-between mb-4">
                <div>
                  <p className="text-sm text-muted-foreground">{bomItems.length} line items · {bomTotals.itemCount} total units</p>
                </div>
                <button onClick={regenerateBOM} className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground hover:bg-accent transition-colors">Regenerate BOM</button>
              </div>
              <KitQuestions questions={kitQuestions} onAnswer={(id, val) => { const next = { ...kitAnswers, [id]: val }; setKitAnswers(next); setBomItems(generateWithKits(next)); }} />

              {/* BOM totals card at top */}
              <div className="grid grid-cols-3 gap-3 mb-6">
                <div className="rounded-lg border border-border bg-card p-4 text-center">
                  <p className="text-[10px] font-medium text-muted-foreground uppercase">Total Cost</p>
                  <p className="text-lg font-bold font-mono mt-1">${fmt(bomTotals.totalCost)}</p>
                </div>
                <div className="rounded-lg border border-border bg-card p-4 text-center">
                  <p className="text-[10px] font-medium text-muted-foreground uppercase">Total Sell</p>
                  <p className="text-lg font-bold font-mono mt-1">${fmt(bomTotals.totalSell)}</p>
                </div>
                <div className="rounded-lg border border-border bg-card p-4 text-center">
                  <p className="text-[10px] font-medium text-muted-foreground uppercase">Profit</p>
                  <p className="text-lg font-bold font-mono text-emerald-400 mt-1">${fmt(bomTotals.totalProfit)}</p>
                </div>
              </div>

              {/* Category sections */}
              {Array.from(bomByCategory).map(([category, items]) => {
                const catCost = items.reduce((s, i) => s + i.cost_price * i.quantity, 0);
                const catSell = items.reduce((s, i) => s + i.sell_price * i.quantity, 0);
                const isAdding = bomAddCategory === category;
                return (
                  <div key={category} className="mb-5 rounded-lg border border-border overflow-hidden">
                    {/* Category header */}
                    <div className="flex items-center justify-between bg-muted/50 px-4 py-2.5 border-b border-border">
                      <div className="flex items-center gap-2">
                        <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{category}</h3>
                        <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">{items.length}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setBomAddCategory(isAdding ? null : category);
                            setBomAddSearch("");
                          }}
                          className="rounded-md border border-border px-2 py-1 text-[11px] text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                        >
                          {isAdding ? "Cancel" : "+ Product"}
                        </button>
                        <button
                          type="button"
                          onClick={() => addCustomToBom(category)}
                          className="rounded-md border border-border px-2 py-1 text-[11px] text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                        >
                          + Custom
                        </button>
                        <span className="ml-2 text-xs font-mono text-muted-foreground">${fmt(catSell)}</span>
                      </div>
                    </div>

                    {/* Inline product search (open when + Product clicked) */}
                    {isAdding && (
                      <div className="border-b border-border bg-card/50 p-3">
                        <input
                          type="text"
                          autoFocus
                          value={bomAddSearch}
                          onChange={(e) => setBomAddSearch(e.target.value)}
                          placeholder={`Search products in ${category}...`}
                          className={inputClass}
                        />
                        <div className="mt-2 max-h-64 overflow-y-auto rounded-md border border-border bg-card">
                          {bomAddResults.length === 0 ? (
                            <p className="px-3 py-3 text-xs text-muted-foreground">
                              No matching products.
                            </p>
                          ) : (
                            bomAddResults.map((p) => (
                              <button
                                key={p.id}
                                type="button"
                                onClick={() => addProductToBom(p, category)}
                                className="flex w-full items-center justify-between gap-3 border-b border-border px-3 py-2 text-left text-sm last:border-0 hover:bg-accent transition-colors"
                              >
                                <div className="min-w-0 flex-1">
                                  <p className="truncate font-medium">{p.name}</p>
                                  <p className="truncate text-[11px] text-muted-foreground">
                                    <span className="font-mono">{p.sku}</span>
                                    {p.supplier && <> · {p.supplier}</>}
                                    {(p.category ?? "").toLowerCase() !== category.toLowerCase() && (
                                      <span className="ml-1 rounded bg-amber-500/10 px-1 text-[10px] text-amber-400">
                                        {p.category}
                                      </span>
                                    )}
                                  </p>
                                </div>
                                <span className="shrink-0 font-mono text-xs">${fmt(p.sell_price)}</span>
                              </button>
                            ))
                          )}
                        </div>
                      </div>
                    )}

                    {/* Items */}
                    <div className="divide-y divide-border">
                      {items.map((item, i) => {
                        const isCustom = item.product_id === null;
                        return (
                          <div key={`${item.product_id ?? "custom"}-${i}`} className="px-4 py-3">
                            <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between lg:gap-4">
                              {/* Product info */}
                              <div className="flex-1 min-w-0">
                                {isCustom ? (
                                  <div className="space-y-1">
                                    <input
                                      type="text"
                                      value={item.product_name}
                                      onChange={(e) => patchBomItem(item, { product_name: e.target.value })}
                                      placeholder="Custom item name"
                                      className="w-full rounded-md border border-border bg-input px-2 py-1 text-sm font-medium focus:border-primary focus:outline-none"
                                    />
                                    <div className="flex gap-2">
                                      <input
                                        type="text"
                                        value={item.sku}
                                        onChange={(e) => patchBomItem(item, { sku: e.target.value })}
                                        placeholder="SKU"
                                        className="w-32 rounded-md border border-border bg-input px-2 py-1 text-[11px] font-mono focus:border-primary focus:outline-none"
                                      />
                                      <input
                                        type="text"
                                        value={item.supplier}
                                        onChange={(e) => patchBomItem(item, { supplier: e.target.value })}
                                        placeholder="Supplier"
                                        className="w-40 rounded-md border border-border bg-input px-2 py-1 text-[11px] focus:border-primary focus:outline-none"
                                      />
                                    </div>
                                  </div>
                                ) : (
                                  <>
                                    <div className="flex items-start gap-2">
                                      {(() => {
                                        const product = rawProducts.find((p) => p.id === item.product_id);
                                        return product?.image_url ? (
                                          <img src={product.image_url} alt="" className="h-9 w-9 rounded border border-border object-contain bg-card shrink-0" />
                                        ) : null;
                                      })()}
                                      <div className="min-w-0 flex-1">
                                    <div className="flex items-center gap-2">
                                      <p className="text-sm font-medium truncate">{item.product_name}</p>
                                      {item.auto_added ? (
                                        <span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary">Auto</span>
                                      ) : (
                                        <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">Manual</span>
                                      )}
                                    </div>
                                    <div className="flex items-center gap-3 mt-0.5 flex-wrap">
                                      {item.sku && <span className="text-[11px] text-muted-foreground font-mono">{item.sku}</span>}
                                      {item.supplier && <span className="text-[11px] text-muted-foreground">{item.supplier}</span>}
                                      {(() => {
                                        const product = rawProducts.find((p) => p.id === item.product_id);
                                        if (!product) return null;
                                        return (
                                          <>
                                            {product.scope_role ? (
                                              <span className="rounded bg-emerald-500/10 px-1 py-0.5 text-[9px] font-medium text-emerald-400" title="Scope role — drives SoW placement">{product.scope_role}</span>
                                            ) : (
                                              <a href={`/settings/products`} target="_blank" rel="noopener" className="rounded bg-amber-500/10 px-1 py-0.5 text-[9px] font-medium text-amber-400 hover:bg-amber-500/20 transition-colors" title="Missing scope role — click to tag">⚠ no scope</a>
                                            )}
                                            {product.labour_code ? (
                                              <span className="rounded bg-blue-500/10 px-1 py-0.5 text-[9px] font-medium text-blue-400" title="Labour code — drives labour calculation">{product.labour_code}</span>
                                            ) : (
                                              <a href={`/settings/products`} target="_blank" rel="noopener" className="rounded bg-amber-500/10 px-1 py-0.5 text-[9px] font-medium text-amber-400 hover:bg-amber-500/20 transition-colors" title="Missing labour code — click to tag">⚠ no labour</a>
                                            )}
                                          </>
                                        );
                                      })()}
                                    </div>
                                      </div>
                                    </div>
                                  </>
                                )}
                              </div>

                              {/* Qty + Pricing */}
                              <div className="flex flex-wrap items-center gap-2 lg:flex-nowrap lg:gap-3 lg:shrink-0">
                                <div>
                                  <p className="lg:hidden text-[10px] text-muted-foreground">Qty</p>
                                  <input
                                    type="number"
                                    min="0"
                                    value={item.quantity}
                                    onChange={(e) => patchBomItem(item, { quantity: parseInt(e.target.value) || 0 })}
                                    className="w-14 rounded-md border border-border bg-input px-2 py-1 text-sm text-center font-mono focus:border-primary focus:outline-none"
                                  />
                                </div>
                                {isCustom ? (
                                  <>
                                    <div className="w-20">
                                      <p className="text-[10px] text-muted-foreground">Cost</p>
                                      <input
                                        type="number"
                                        min="0"
                                        step="0.01"
                                        value={item.cost_price || ""}
                                        onChange={(e) => patchBomItem(item, { cost_price: parseFloat(e.target.value) || 0 })}
                                        placeholder="$0"
                                        className="w-full rounded-md border border-border bg-input px-2 py-1 text-xs text-right font-mono focus:border-primary focus:outline-none"
                                      />
                                    </div>
                                    <div className="w-20">
                                      <p className="text-[10px] text-muted-foreground">Sell</p>
                                      <input
                                        type="number"
                                        min="0"
                                        step="0.01"
                                        value={item.sell_price || ""}
                                        onChange={(e) => patchBomItem(item, { sell_price: parseFloat(e.target.value) || 0 })}
                                        placeholder="$0"
                                        className="w-full rounded-md border border-border bg-input px-2 py-1 text-xs text-right font-mono focus:border-primary focus:outline-none"
                                      />
                                    </div>
                                  </>
                                ) : (
                                  <div className="w-20 text-right">
                                    <p className="text-[10px] text-muted-foreground">Unit</p>
                                    <p className="text-xs font-mono">${fmt(item.sell_price)}</p>
                                  </div>
                                )}
                                <div className="w-24 text-right">
                                  <p className="text-[10px] text-muted-foreground">Line Total</p>
                                  <p className="text-sm font-mono font-medium">${fmt(item.sell_price * item.quantity)}</p>
                                </div>
                                <button
                                  type="button"
                                  onClick={() => deleteBomItem(item)}
                                  title="Remove item"
                                  className="text-muted-foreground hover:text-red-400 transition-colors"
                                >
                                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M18 6 6 18" />
                                    <path d="m6 6 12 12" />
                                  </svg>
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                      {items.length === 0 && (
                        <div className="px-4 py-6 text-center text-xs text-muted-foreground">
                          No items. Add a product or custom item above.
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </>
          )}

          {/* Untagged-product warning — banner when any BOM line has a product
              with no scope_role assigned. They'll still appear in the SoW
              (under Miscellaneous) but tagging them puts them in the right
              system block with proper wording. */}
          {(() => {
            const lineItems = quoteMode === "manual" ? manualBomItems : bomItems;
            const productLookup = new Map(rawProducts.map((p) => [p.id, p]));
            const untagged: { name: string; sku: string }[] = [];
            const seen = new Set<string>();
            for (const it of lineItems) {
              const pid = (it as any).product_id;
              if (!pid || seen.has(pid)) continue;
              const product = productLookup.get(pid);
              if (!product) continue;
              if (!product.scope_role) {
                seen.add(pid);
                untagged.push({ name: product.name, sku: product.sku ?? "" });
              }
            }
            if (untagged.length === 0) return null;
            return (
              <div className="mt-6 rounded-lg border border-amber-500/30 bg-amber-500/5 p-4">
                <div className="flex items-start gap-3">
                  <svg className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" /><line x1="12" y1="9" x2="12" y2="13" /><line x1="12" y1="17" x2="12.01" y2="17" />
                  </svg>
                  <div className="flex-1 min-w-0">
                    <p className="text-xs font-semibold text-amber-300 uppercase tracking-wider">
                      {untagged.length} untagged {untagged.length === 1 ? "product" : "products"} on this BOM
                    </p>
                    <p className="text-[11px] text-amber-200/90 mt-1 leading-relaxed">
                      These products don't have a scope role and will land in the <strong>Additional items</strong> block on the scope of works. Tag them in <a href="/settings/products" target="_blank" rel="noopener noreferrer" className="underline hover:text-amber-100">Settings → Products</a> so they appear in the right system block.
                    </p>
                    <ul className="mt-2 space-y-0.5 text-[11px] text-amber-200/80">
                      {untagged.slice(0, 8).map((u, i) => (
                        <li key={i} className="font-mono">• {u.name}{u.sku ? ` (${u.sku})` : ""}</li>
                      ))}
                      {untagged.length > 8 && (
                        <li className="text-amber-200/60 italic">…and {untagged.length - 8} more</li>
                      )}
                    </ul>
                  </div>
                </div>
              </div>
            );
          })()}

          {/* Scope of Works preview — auto-generated from BOM */}
          <details className="mt-6 rounded-lg border border-border bg-card overflow-hidden group">
            <summary className="flex items-center justify-between bg-muted/40 px-4 py-2.5 cursor-pointer list-none select-none hover:bg-muted/60 transition-colors">
              <div className="flex items-center gap-2">
                <svg className="h-3.5 w-3.5 text-muted-foreground transition-transform group-open:rotate-90" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="9 18 15 12 9 6" />
                </svg>
                <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Scope of Works Preview</h3>
                <span className="text-[10px] text-muted-foreground/70">— auto-generated from this quote's BOM</span>
              </div>
            </summary>
            <div className="p-4">
              {(() => {
                const scopeBom = (quoteMode === "manual" ? manualBomItems : bomItems).map((it: any) => ({
                  product_id: it.product_id ?? null,
                  quantity: Number(it.quantity) || 0,
                  customer_supplied: !!it.customer_supplied,
                }));
                const scopeProducts = rawProducts.map((p) => ({ id: p.id, scope_role: p.scope_role ?? null, name: p.name, sku: p.sku }));
                const scope = generateScopeOfWorks(scopeBom, scopeProducts, siteInfo, undefined, undefined, deviceCounts);
                if (scope.systems.length === 0) {
                  return <p className="text-xs text-muted-foreground italic">Add items to the BOM to see the scope of works.</p>;
                }
                return (
                  <div className="space-y-3 text-xs">
                    {/* Summary lead */}
                    {scope.summary.lead && (
                      <p className="text-[11px] text-foreground/80 leading-relaxed">{scope.summary.lead}</p>
                    )}

                    {/* System cards */}
                    {scope.systems.map((sys) => (
                      <div key={sys.id} className="rounded-md border border-border bg-background overflow-hidden">
                        <div className="flex items-center justify-between gap-2 bg-muted/40 px-3 py-1.5">
                          <div className="flex items-center gap-2">
                            <span className="inline-flex h-5 w-5 items-center justify-center rounded bg-foreground text-[10px] font-bold text-background">{sys.iconLabel}</span>
                            <span className="text-[12px] font-semibold text-foreground">{sys.name}</span>
                          </div>
                          {sys.countSummary && (
                            <span className="text-[10px] font-mono text-muted-foreground">{sys.countSummary}</span>
                          )}
                        </div>
                        <div className="px-3 py-2">
                          {sys.lead && <p className="text-[11px] text-foreground/80 mb-1.5 leading-relaxed">{sys.lead}</p>}
                          <ul className="space-y-1">
                            {sys.items.map((it, i) => {
                              const { text, para } = parseScopeItem(it);
                              return (
                                <li key={i} className={`text-[11px] text-muted-foreground leading-relaxed relative ${para ? "" : "pl-3"}`}>
                                  {!para && <span className="absolute left-0 top-2 h-1 w-1 rounded-full bg-emerald-500" />}
                                  <span dangerouslySetInnerHTML={{ __html: text }} />
                                </li>
                              );
                            })}
                          </ul>
                        </div>
                      </div>
                    ))}

                    {/* By Others */}
                    {scope.byOthers.map((blk) => (
                      <div key={blk.id} className="rounded-md border border-amber-500/30 bg-amber-500/5 overflow-hidden">
                        <div className="px-3 py-1.5 bg-amber-500/10">
                          <span className="text-[10px] font-semibold uppercase tracking-wider text-amber-300">{blk.name}</span>
                        </div>
                        <ul className="px-3 py-2 space-y-1">
                          {blk.items.map((it, i) => {
                            const { text, para } = parseScopeItem(it);
                            return (
                              <li key={i} className={`text-[11px] text-amber-200/90 leading-relaxed relative ${para ? "" : "pl-3"}`}>
                                {!para && <span className="absolute left-0 top-2 h-1 w-1 rounded-full bg-amber-500" />}
                                <span dangerouslySetInnerHTML={{ __html: text }} />
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    ))}

                    {/* Hard exclusion */}
                    {scope.hardExclusion && (
                      <div className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-1.5 text-center text-[11px] font-semibold text-destructive">
                        {scope.hardExclusion}
                      </div>
                    )}

                    {/* Ongoing costs */}
                    {scope.ongoingCosts.length > 0 && (
                      <div className="rounded-md border border-border bg-muted/20 px-3 py-2">
                        <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground mb-1">Ongoing Costs</p>
                        {scope.ongoingCosts.map((c, i) => (
                          <div key={c.id} className={`flex justify-between gap-3 py-0.5 text-[11px] ${i < scope.ongoingCosts.length - 1 ? "border-b border-dashed border-border" : ""}`}>
                            <span className="text-muted-foreground">{c.desc}</span>
                            <span className="font-mono text-foreground">{c.price}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })()}
            </div>
          </details>
        </div>
      )}

      {/* STEP 4: LABOUR — manual mode */}
      {/* Invoice-style line-item editor. Users pick a category (Labour /
          Shipping / Call-out / Other), describe the line, set qty and a
          cost/sell pair per unit — cost is what it costs us, sell is what
          the customer pays, and the margin flows into profit. */}
      {step === 3 && quoteMode === "manual" && (
        <div className="space-y-4 max-w-3xl">
          <div className="rounded-lg border border-border overflow-hidden">
            <div className="hidden lg:grid grid-cols-[130px_1fr_64px_104px_104px_104px_28px] gap-2 bg-muted/50 px-4 py-2.5 border-b border-border text-[10px] font-medium text-muted-foreground uppercase tracking-wider">
              <span>Type</span>
              <span>Description</span>
              <span className="text-center">Qty</span>
              <span className="text-right">Cost $</span>
              <span className="text-right">Sell $</span>
              <span className="text-right">Total</span>
              <span></span>
            </div>
            <div className="divide-y divide-border">
              {manualLabourLines.map((line) => {
                const lineTotal = (Number(line.quantity) || 0) * (Number(line.unitAmount) || 0);
                return (
                  <div key={line.id} className="grid grid-cols-3 gap-2 lg:grid-cols-[130px_1fr_64px_104px_104px_104px_28px] items-center px-4 py-3 lg:py-2">
                    <select
                      value={MANUAL_LABOUR_CATEGORIES.includes(line.category as typeof MANUAL_LABOUR_CATEGORIES[number]) ? line.category : "Other"}
                      onChange={(e) => {
                        const v = e.target.value;
                        setManualLabourLines((prev) => prev.map((l) => l.id === line.id ? { ...l, category: v } : l));
                      }}
                      className="rounded-md border border-border bg-input px-2 py-1 text-xs focus:border-primary focus:outline-none"
                    >
                      {MANUAL_LABOUR_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
                    </select>
                    <input
                      type="text"
                      value={line.description}
                      onChange={(e) => setManualLabourLines((prev) => prev.map((l) => l.id === line.id ? { ...l, description: e.target.value } : l))}
                      placeholder="e.g. Site install — 8 hours"
                      className="col-span-2 lg:col-span-1 rounded-md border border-border bg-input px-2 py-1 text-xs focus:border-primary focus:outline-none"
                    />
                    <div>
                      <p className="lg:hidden text-[10px] text-muted-foreground mb-0.5">Qty</p>
                      <input
                        type="number"
                        min="0"
                        step="0.25"
                        value={line.quantity || ""}
                        onChange={(e) => setManualLabourLines((prev) => prev.map((l) => l.id === line.id ? { ...l, quantity: parseFloat(e.target.value) || 0 } : l))}
                        placeholder="0"
                        className="w-full rounded-md border border-border bg-input px-2 py-1 text-xs text-center font-mono focus:border-primary focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                      />
                    </div>
                    <div>
                      <p className="lg:hidden text-[10px] text-muted-foreground mb-0.5">Cost $</p>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={line.unitCost ?? ""}
                        onChange={(e) => setManualLabourLines((prev) => prev.map((l) => l.id === line.id ? { ...l, unitCost: parseFloat(e.target.value) || 0 } : l))}
                        placeholder="0.00"
                        title="What this line costs us per unit (wages, subbie, freight)"
                        className="w-full rounded-md border border-border bg-input px-2 py-1 text-xs text-right font-mono text-muted-foreground focus:border-primary focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                      />
                    </div>
                    <div>
                      <p className="lg:hidden text-[10px] text-muted-foreground mb-0.5">Sell $</p>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={line.unitAmount || ""}
                        onChange={(e) => setManualLabourLines((prev) => prev.map((l) => l.id === line.id ? { ...l, unitAmount: parseFloat(e.target.value) || 0 } : l))}
                        placeholder="0.00"
                        title="What the customer pays per unit (ex GST)"
                        className="w-full rounded-md border border-border bg-input px-2 py-1 text-xs text-right font-mono focus:border-primary focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                      />
                    </div>
                    <div className="col-span-2 lg:col-span-1 flex items-center justify-between lg:justify-end">
                      <span className="lg:hidden text-[10px] text-muted-foreground">Total</span>
                      <span className="text-right text-xs font-mono text-foreground">${fmt(lineTotal)}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setManualLabourLines((prev) => prev.length > 1 ? prev.filter((l) => l.id !== line.id) : prev)}
                      disabled={manualLabourLines.length <= 1}
                      className="text-muted-foreground hover:text-red-400 disabled:opacity-30 transition-colors justify-self-end lg:justify-self-center"
                      title="Remove line"
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M18 6 6 18" /><path d="m6 6 12 12" />
                      </svg>
                    </button>
                  </div>
                );
              })}
            </div>
            <div className="flex items-center justify-between px-4 py-2 bg-muted/30 border-t border-border">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setManualLabourLines((prev) => [...prev, { id: `ml_${Math.random().toString(36).slice(2, 8)}`, description: "", category: "Labour", quantity: 1, unitCost: costRate, unitAmount: 0 }])}
                  className="rounded-md border border-border px-2 py-1 text-[11px] text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                >
                  + Add line
                </button>
                <button
                  type="button"
                  onClick={() => setManualLabourLines((prev) => [...prev, { id: `ml_${Math.random().toString(36).slice(2, 8)}`, description: "IT Service", category: "Labour", quantity: 1, unitCost: costRate, unitAmount: itServiceRate }])}
                  className="rounded-md border border-primary/30 bg-primary/5 px-2 py-1 text-[11px] text-primary hover:bg-primary/10 transition-colors"
                  title={`Add an IT Service labour line at $${fmt(itServiceRate)}/hr`}
                >
                  + IT Service (${fmt(itServiceRate)}/hr)
                </button>
              </div>
              <div className="text-sm font-mono flex items-center gap-4">
                <span className="text-xs text-muted-foreground">Cost <span className="text-foreground">${fmt(manualLabourData.grandTotalCost)}</span></span>
                <span className="text-xs text-muted-foreground">Profit <span className="text-emerald-400">${fmt(manualLabourData.grandTotalSell - manualLabourData.grandTotalCost)}</span></span>
                <span><span className="text-muted-foreground text-xs mr-2">Total</span><span className="font-semibold">${fmt(manualLabourData.grandTotalSell)}</span></span>
              </div>
            </div>
          </div>
          <p className="text-[11px] text-muted-foreground">
            Sell is what the customer pays per unit (ex GST); Cost is what it costs us (wages, subbie, freight). Labour defaults to your billing-settings cost rate (${fmt(costRate)}/hr) — the margin on every line flows into the quote&apos;s profit.
          </p>
          {electricianPanel}
          {subcontractPanel}
        </div>
      )}

      {step === 3 && quoteMode !== "manual" && labourData && (
        <div className="space-y-5">
          {/* Docklands warning */}
          {labourWarnings.length > 0 && (
            <div className="rounded-lg border-2 border-red-500 bg-red-500/10 p-4">
              <p className="text-sm font-bold text-red-400">WARNING — MANDATORY LABOUR MISSING</p>
              {labourWarnings.map((w, i) => (<p key={i} className="text-xs text-red-400 mt-1">{w.name}: {w.warning}</p>))}
            </div>
          )}

          {/* Saved quotes never recalc labour on their own (the BOM can change
              under it via Apply / Regenerate BOM). Explicit button; keeps hour
              overrides and custom lines. */}
          {isEditing && (
            <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-card/50 px-4 py-2.5">
              <p className="text-xs text-muted-foreground">Labour is as saved. If the BOM or device counts changed, recalculate — your hour overrides and custom lines are kept.</p>
              <button
                type="button"
                onClick={() => { regenerateLabour(); toast("Labour recalculated from the BOM — overrides and custom lines kept"); }}
                className="shrink-0 rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
              >
                Recalculate labour
              </button>
            </div>
          )}

          {/* Labour totals at top */}
          <div className="grid grid-cols-3 gap-3">
            <div className="rounded-lg border border-border bg-card p-4 text-center">
              <p className="text-[10px] font-medium text-muted-foreground uppercase">Total Hours</p>
              <p className="text-lg font-bold font-mono mt-1">{labourData.grandTotalHours}h</p>
            </div>
            <div className="rounded-lg border border-border bg-card p-4 text-center">
              <p className="text-[10px] font-medium text-muted-foreground uppercase">Total Cost</p>
              <p className="text-lg font-bold font-mono mt-1">${fmt(labourData.grandTotalCost)}</p>
            </div>
            <div className="rounded-lg border border-border bg-card p-4 text-center">
              <p className="text-[10px] font-medium text-muted-foreground uppercase">Total Sell</p>
              <p className="text-lg font-bold font-mono mt-1">${fmt(labourData.grandTotalSell)}</p>
            </div>
          </div>

          {/* Labour sections */}
          {labourData.sections.map((section, si) => (
            <div key={section.name} className="rounded-lg border border-border overflow-hidden">
              {/* Section header */}
              <div className="flex items-center justify-between bg-muted/50 px-4 py-2.5 border-b border-border">
                <div className="flex items-center gap-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{section.name}</h3>
                  {section.mandatory && <span className="rounded-full bg-red-500/10 px-1.5 py-0.5 text-[10px] font-medium text-red-400">Mandatory</span>}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => addLabourLine(si)}
                    className="rounded-md border border-border px-2 py-1 text-[11px] text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                  >
                    + Line
                  </button>
                  <span className="ml-2 text-xs font-mono text-muted-foreground">{section.totalHours}h</span>
                  <span className="text-xs font-mono text-muted-foreground">${fmt(section.totalSell)}</span>
                </div>
              </div>

              {section.warning && (
                <div className="bg-red-500/10 border-b border-red-500/30 px-4 py-2">
                  <p className="text-xs font-bold text-red-400">{section.warning}</p>
                </div>
              )}

              {/* Items */}
              <div className="divide-y divide-border">
                {section.items.map((item, ii) => (
                  <div key={`${si}-${ii}`} className="flex items-center gap-4 px-4 py-2.5">
                    <div className="flex-1 min-w-0">
                      {item.isCustom ? (
                        <input
                          type="text"
                          value={item.name}
                          onChange={(e) => updateLabourName(si, ii, e.target.value)}
                          placeholder="Line item name"
                          className="w-full rounded-md border border-border bg-input px-2 py-1 text-sm focus:border-primary focus:outline-none"
                        />
                      ) : (
                        <>
                          <p className="text-sm">{item.name}</p>
                          <p className="text-[10px] text-muted-foreground">{item.formula}</p>
                        </>
                      )}
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      <div className="flex items-center gap-1.5 w-[7.5rem] justify-end">
                        <input
                          type="number"
                          min="0"
                          step={item.isDollarInput ? "1" : item.unitRate ? "1" : "0.25"}
                          value={item.hours}
                          onChange={(e) => updateLabourHours(si, ii, parseFloat(e.target.value) || 0)}
                          className="w-20 rounded-md border border-border bg-input px-2 py-1 text-sm text-center font-mono focus:border-primary focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                        />
                        <span className="text-[10px] text-muted-foreground w-6">{item.isDollarInput ? '$' : item.unitLabel || 'hrs'}</span>
                      </div>
                      <span className="w-20 text-right text-sm font-mono">
                        ${fmt(item.isDollarInput ? item.hours : item.unitRate ? item.hours * item.unitRate : item.hours * (labourData?.sellRate || 150))}
                      </span>
                      <button
                        type="button"
                        onClick={() => deleteLabourLine(si, ii)}
                        title="Remove line"
                        className="text-muted-foreground hover:text-red-400 transition-colors"
                      >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M18 6 6 18" />
                          <path d="m6 6 12 12" />
                        </svg>
                      </button>
                    </div>
                  </div>
                ))}
                {section.items.length === 0 && (
                  <div className="px-4 py-6 text-center text-xs text-muted-foreground">
                    No lines. Click + Line to add one.
                  </div>
                )}
              </div>
            </div>
          ))}

          {/* Fixed costs */}
          {labourData.fixedCosts.length > 0 && (
          <div className="rounded-lg border border-border overflow-hidden">
            <div className="bg-muted/50 px-4 py-2.5 border-b border-border">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Fixed Costs</h3>
            </div>
            <div className="divide-y divide-border">
              {labourData.fixedCosts.map((fc, i) => (
                <div key={i} className="flex items-center justify-between px-4 py-2.5">
                  <span className="text-sm">{fc.name}</span>
                  <div className="flex gap-6 text-sm font-mono">
                    <span className="text-muted-foreground w-24 text-right">Cost ${fmt(fc.cost)}</span>
                    <span className="w-24 text-right">Sell ${fmt(fc.sell)}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
          )}
        </div>
      )}

      {/* STEP 5: SCOPE OF WORKS — manual mode only */}
      {step === 4 && quoteMode === "manual" && (
        <div className="space-y-4 max-w-3xl">
          <div>
            <label className="block text-xs font-medium text-muted-foreground uppercase tracking-wider mb-1">
              Scope of Works
            </label>
            <p className="text-[11px] text-muted-foreground mb-2">
              Rich-text scope shown on the customer-facing quote. The "no electrical works" exclusion and the standards-and-codes paragraph are pre-filled — edit the middle section to describe the actual job. No assumptions are auto-generated.
            </p>
            <RichTextEditor
              value={manualScope}
              onChange={setManualScope}
              placeholder="Write the scope of works for this job…"
              minHeight={420}
            />
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setManualScope(MANUAL_SCOPE_BOILERPLATE)}
              className="rounded-md border border-border px-3 py-1.5 text-[11px] text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
            >
              Reset to boilerplate
            </button>
          </div>

          {/* Ongoing costs — same list a plan quote derives from its BOM.
              Tick the ones that apply; they print under "Ongoing Costs" on
              the PDF, response page and proposal exactly like a plan quote. */}
          <div className="rounded-lg border border-border bg-card">
            <div className="px-4 py-2.5 border-b border-border">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Ongoing Costs</span>
              <span className="text-[11px] text-muted-foreground ml-2">— recurring charges shown on the quote. Tick the ones that apply.</span>
            </div>
            <div className="p-3 space-y-1.5">
              {ONGOING_COST_CATALOGUE.map((c) => {
                const on = manualOngoingCosts.includes(c.id);
                return (
                  <label
                    key={c.id}
                    className={`flex items-center gap-2.5 px-2 py-1.5 rounded-md cursor-pointer hover:bg-accent ${on ? "" : "opacity-60"}`}
                  >
                    <input
                      type="checkbox"
                      checked={on}
                      onChange={(e) => toggleManualOngoingCost(c.id, e.target.checked)}
                      className="h-4 w-4 rounded accent-primary"
                    />
                    <span className={`flex-1 text-xs ${on ? "text-foreground" : "text-muted-foreground"}`}>{c.desc}</span>
                    <span className="font-mono text-[11px] text-muted-foreground">{c.price}</span>
                  </label>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* STEP 5: EXTRAS — plan mode */}
      {step === 4 && quoteMode !== "manual" && (
        <div className="max-w-2xl">
          <p className="text-xs text-muted-foreground mb-4">Freight, travel, accommodation, and other costs. Leave at $0 for items not applicable.</p>
          <div className="rounded-lg border border-border overflow-hidden">
            {/* Header */}
            <div className="grid grid-cols-[1fr_120px] gap-3 bg-muted/50 px-4 py-2.5 border-b border-border">
              <span className="text-xs font-medium text-muted-foreground">Item</span>
              <span className="text-xs font-medium text-muted-foreground text-center">Amount</span>
            </div>
            {/* Rows */}
            <div className="divide-y divide-border">
              {extras.map((extra, i) => (
                <div key={i} className="grid grid-cols-[1fr_120px] gap-3 items-center px-4 py-2.5">
                  <div>
                    <span className="text-sm">{extra.description}</span>
                    <span className="ml-2 text-[10px] text-muted-foreground">{extra.category}</span>
                  </div>
                  <input
                    type="number"
                    min="0"
                    value={extra.sell || ""}
                    onChange={(e) => { const v = parseFloat(e.target.value) || 0; setExtras((prev) => prev.map((ex, ei) => ei === i ? { ...ex, cost: v, sell: v } : ex)); }}
                    placeholder="$0"
                    className="w-full rounded-md border border-border bg-input px-2 py-1 text-sm text-center font-mono focus:border-primary focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                  />
                </div>
              ))}
            </div>
            {/* Totals */}
            {extras.some((e) => e.sell > 0) && (
              <div className="grid grid-cols-[1fr_120px] gap-3 items-center px-4 py-2.5 bg-muted/30 border-t border-border">
                <span className="text-xs font-medium text-muted-foreground">Total Extras</span>
                <span className="text-sm font-mono text-right">${fmt(extras.reduce((s, e) => s + e.sell, 0))}</span>
              </div>
            )}
          </div>

          {electricianPanel}
          {subcontractPanel}
        </div>
      )}

      {/* STEP 6: SUMMARY */}
      {step === 5 && summary && (
        <div className="space-y-6">
          <LintPanel findings={lintFindings} overrides={lintOverrides} onOverride={(k, v) => setLintOverrides((o) => ({ ...o, [k]: v }))} onReloadPlan={linkedPlan ? () => { reloadFromPlan(); setStep(1); } : undefined} />
          {/* Quote type / mode badges */}
          <div className="flex items-center gap-2">
            <span className={`rounded-full px-3 py-1 text-xs font-medium ${quoteType === "progress" ? "bg-primary/10 text-primary" : "bg-muted text-foreground"}`}>
              {quoteType === "progress" ? "Progress Payments" : "Full Quote"}
            </span>
            {quoteMode === "manual" && (
              <span className="rounded-full px-3 py-1 text-xs font-medium bg-muted text-foreground">Manual Quote</span>
            )}
          </div>

          {/* Manual scope of works preview — renders the rich-text HTML so
              what's shown here matches the customer PDF. */}
          {quoteMode === "manual" && manualScope && (
            <div className="rounded-lg border border-border bg-card p-4">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2">Scope of Works</h3>
              <div
                className="prose prose-sm dark:prose-invert max-w-none [&_p]:my-1.5 [&_h1]:text-base [&_h1]:font-bold [&_h2]:text-sm [&_h2]:font-semibold [&_h3]:text-sm [&_h3]:font-semibold [&_ul]:list-disc [&_ul]:ml-5 [&_ol]:list-decimal [&_ol]:ml-5"
                dangerouslySetInnerHTML={{ __html: manualScope }}
              />
              {manualOngoingCosts.length > 0 && (
                <div className="mt-3 rounded-md border border-border bg-muted/20 px-3 py-2">
                  <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground mb-1">Ongoing Costs</p>
                  {ONGOING_COST_CATALOGUE.filter((c) => manualOngoingCosts.includes(c.id)).map((c, i, arr) => (
                    <div key={c.id} className={`flex justify-between gap-3 py-0.5 text-[11px] ${i < arr.length - 1 ? "border-b border-dashed border-border" : ""}`}>
                      <span className="text-muted-foreground">{c.desc}</span>
                      <span className="font-mono text-foreground">{c.price}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Internal breakdown — always shown */}
          <div className="rounded-lg border border-border bg-card p-4">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-3">Internal Breakdown</h3>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-sm">
              <div><p className="text-[10px] text-muted-foreground uppercase">Materials</p><p className="font-mono mt-0.5">Cost ${fmt(summary.materials.cost)}</p><p className="font-mono text-muted-foreground">Sell ${fmt(summary.materials.sell)}</p></div>
              <div><p className="text-[10px] text-muted-foreground uppercase">Labour</p><p className="font-mono mt-0.5">Cost ${fmt(summary.labour.totalCost)}</p><p className="font-mono text-muted-foreground">Sell ${fmt(summary.labour.totalSell)}</p></div>
              <div><p className="text-[10px] text-muted-foreground uppercase">Fixed</p><p className="font-mono mt-0.5">Cost ${fmt(summary.fixedCosts.totalCost)}</p><p className="font-mono text-muted-foreground">Sell ${fmt(summary.fixedCosts.totalSell)}</p></div>
              <div><p className="text-[10px] text-muted-foreground uppercase">Extras</p><p className="font-mono mt-0.5">Cost ${fmt(summary.extras.cost)}</p><p className="font-mono text-muted-foreground">Sell ${fmt(summary.extras.sell)}</p></div>
              {summary.electrician && (
                <div className="col-span-2 sm:col-span-4 rounded-md border border-border bg-muted/20 px-3 py-2">
                  <p className="text-[10px] text-muted-foreground uppercase">Electrician — as they will invoice it (ex GST)</p>
                  <div className="mt-1 grid grid-cols-2 sm:grid-cols-4 gap-3 font-mono text-sm">
                    <div><p className="text-[10px] text-muted-foreground">Rough In</p><p>${fmt(summary.electrician.roughIn)}</p></div>
                    <div><p className="text-[10px] text-muted-foreground">Fit Off</p><p>${fmt(summary.electrician.fitOff)}</p></div>
                    {summary.electrician.other > 0 && <div><p className="text-[10px] text-muted-foreground">Other</p><p>${fmt(summary.electrician.other)}</p></div>}
                    <div><p className="text-[10px] text-muted-foreground">Total cost → sell ({summary.electrician.multiplier === 2 ? "2x" : "+ 30%"})</p><p>${fmt(summary.electrician.cost)} <span className="text-muted-foreground">→ ${fmt(summary.electrician.sell)}</span></p></div>
                  </div>
                </div>
              )}
              {summary.subcontract && (
                <div><p className="text-[10px] text-muted-foreground uppercase">{summary.subcontract.label}{summary.subcontract.contractor ? ` — ${summary.subcontract.contractor}` : ""}</p><p className="font-mono mt-0.5">Cost ${fmt(summary.subcontract.cost)}</p><p className="font-mono text-muted-foreground">Sell ${fmt(summary.subcontract.sell)}</p></div>
              )}
            </div>
          </div>

          {/* Progress Payment breakdown — only for progress quotes */}
          {quoteType === "progress" && isManualProgress && (
            <div className="rounded-lg border border-border bg-card p-4">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-1">Progress Payment Split</h3>
              <p className="text-[11px] text-muted-foreground mb-3">
                Enter the PP1 and PP2 amounts (ex GST). PP1 is invoiced on acceptance; PP2 auto-generates on job completion. Line-item total for reference: <span className="font-mono text-foreground">${fmt(summary.totalExGST)}</span>.
              </p>
              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="block text-xs font-medium text-muted-foreground mb-1">PP1 — Due on Acceptance (ex GST)</label>
                  <div className="flex items-center gap-1.5">
                    <span className="text-muted-foreground">$</span>
                    <input
                      type="number" step="0.01" min="0" inputMode="decimal"
                      value={manualPp1}
                      onChange={(e) => setManualPp1(e.target.value)}
                      placeholder="0.00"
                      className="block w-full rounded-md border border-border bg-input px-3 py-2 text-sm font-mono text-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
                    />
                  </div>
                  <p className="mt-1 text-[10px] text-muted-foreground">inc GST ${fmt(manualPp1Num * 1.1)}</p>
                </div>
                <div>
                  <label className="block text-xs font-medium text-muted-foreground mb-1">PP2 — Due on Completion (ex GST)</label>
                  <div className="flex items-center gap-1.5">
                    <span className="text-muted-foreground">$</span>
                    <input
                      type="number" step="0.01" min="0" inputMode="decimal"
                      value={manualPp2}
                      onChange={(e) => setManualPp2(e.target.value)}
                      placeholder="0.00"
                      className="block w-full rounded-md border border-border bg-input px-3 py-2 text-sm font-mono text-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
                    />
                  </div>
                  <p className="mt-1 text-[10px] text-muted-foreground">inc GST ${fmt(manualPp2Num * 1.1)}</p>
                </div>
              </div>
              <div className="mt-3 flex justify-between border-t border-border pt-2 text-sm font-medium">
                <span>PP1 + PP2 (ex GST)</span>
                <span className="font-mono">${fmt(manualPp1Num + manualPp2Num)}</span>
              </div>
            </div>
          )}
          {quoteType === "progress" && !isManualProgress && (
            <div className="grid gap-4 lg:grid-cols-2">
              <div className="rounded-lg border border-border bg-card p-4">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-3">PP1 — Due on Acceptance</h3>
                <div className="space-y-2 text-sm">
                  <div className="flex justify-between"><span className="text-muted-foreground">Parts Cost</span><span className="font-mono">${fmt(summary.pp1.partsCost)}</span></div>
                  <div className="flex justify-between"><span className="text-muted-foreground">Labour Cost</span><span className="font-mono">${fmt(summary.pp1.labourCost)}</span></div>
                  <div className="flex justify-between"><span className="text-muted-foreground">Callout</span><span className="font-mono">${fmt(summary.pp1.callout)}</span></div>
                  <div className="flex justify-between"><span className="text-muted-foreground">Incidentals</span><span className="font-mono">${fmt(summary.pp1.incidentals)}</span></div>
                  <div className="flex justify-between"><span className="text-muted-foreground">Admin</span><span className="font-mono">${fmt(summary.pp1.admin)}</span></div>
                  <div className="flex justify-between"><span className="text-muted-foreground">Extras</span><span className="font-mono">${fmt(summary.pp1.extrasCost)}</span></div>
                  {pp1OverrideValid && (
                    <div className="flex justify-between"><span className="text-muted-foreground">Manual adjustment</span><span className="font-mono">{pp1OverrideNum >= summary.pp1.total ? "+" : "−"}${fmt(Math.abs(pp1OverrideNum - summary.pp1.total))}</span></div>
                  )}
                  <div className="flex justify-between border-t border-border pt-2 font-medium"><span>PP1 Total</span><span className="font-mono">${fmt(effPp1)}</span></div>
                </div>
              </div>
              <div className="rounded-lg border border-border bg-card p-4">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-3">PP2 — Due on Completion</h3>
                <div className="space-y-2 text-sm">
                  <div className="flex justify-between"><span className="text-muted-foreground">Parts Markup</span><span className="font-mono">${fmt(summary.pp2.partsProfit)}</span></div>
                  <div className="flex justify-between"><span className="text-muted-foreground">Labour Profit</span><span className="font-mono">${fmt(summary.pp2.labourProfit)}</span></div>
                  <div className="flex justify-between"><span className="text-muted-foreground">Fixed Profit</span><span className="font-mono">${fmt(summary.pp2.fixedProfit)}</span></div>
                  <div className="flex justify-between"><span className="text-muted-foreground">Extras Profit</span><span className="font-mono">${fmt(summary.pp2.extrasProfit)}</span></div>
                  {summary.pp2.uplift > 0.005 && (
                    <div className="flex justify-between"><span className="text-muted-foreground">Uplift</span><span className="font-mono">${fmt(summary.pp2.uplift)}</span></div>
                  )}
                  {pp1OverrideValid && (
                    <div className="flex justify-between"><span className="text-muted-foreground">Manual adjustment</span><span className="font-mono">{pp1OverrideNum >= summary.pp1.total ? "−" : "+"}${fmt(Math.abs(pp1OverrideNum - summary.pp1.total))}</span></div>
                  )}
                  <div className="flex justify-between border-t border-border pt-2 font-medium"><span>PP2 Total</span><span className="font-mono">${fmt(effPp2)}</span></div>
                </div>
              </div>
            </div>
          )}

          {/* Totals */}
          <div className="rounded-lg border-2 border-primary/30 bg-card p-6 text-center space-y-3">
            {summary.subcontract && summary.ours && !isManualProgress && (
              <div className="grid grid-cols-2 gap-4 pb-3 border-b border-border text-left">
                <div><p className="text-[10px] text-muted-foreground uppercase">Centrefit scope (ex GST)</p><p className="text-lg font-bold font-mono">${fmt(summary.ours.exGST)}</p></div>
                <div><p className="text-[10px] text-muted-foreground uppercase">{summary.subcontract.label}{summary.subcontract.contractor ? ` — ${summary.subcontract.contractor}` : ""} (ex GST)</p><p className="text-lg font-bold font-mono">${fmt(summary.subcontract.sell)}</p></div>
              </div>
            )}
            <div>
              <p className="text-xs text-muted-foreground uppercase">Total Price (ex GST)</p>
              <p className="text-2xl font-bold font-mono">${fmt(isManualProgress ? effPp1 + effPp2 : summary.totalExGST)}</p>
              {!isManualProgress && summary.override && (
                <p className="text-[11px] text-amber-400">Negotiated — list ${fmt(summary.override.listExGST)} ex GST</p>
              )}
            </div>
            <div><p className="text-xs text-muted-foreground">GST (10%)</p><p className="text-lg font-mono">${fmt(isManualProgress ? (effPp1 + effPp2) * 0.1 : summary.gst)}</p></div>
            <div className="border-t border-border pt-3"><p className="text-xs text-muted-foreground uppercase">Total (inc GST)</p><p className="text-3xl font-bold font-mono">${fmt(isManualProgress ? (effPp1 + effPp2) * 1.1 : summary.totalIncGST)}</p></div>

            {quoteType === "progress" && (
              <div className="grid grid-cols-2 gap-4 pt-3 border-t border-border">
                <div><p className="text-[10px] text-muted-foreground uppercase">PP1 (inc GST)</p><p className="text-lg font-bold font-mono">${fmt(effPp1 * 1.1)}</p></div>
                <div><p className="text-[10px] text-muted-foreground uppercase">PP2 (inc GST)</p><p className="text-lg font-bold font-mono">${fmt(effPp2 * 1.1)}</p></div>
              </div>
            )}

            <div className="pt-2"><p className="text-xs text-muted-foreground uppercase">Total Profit</p><p className="text-2xl font-bold font-mono text-emerald-400">${fmt(summary.profit)}</p></div>
          </div>

          {/* Discount toggle + (progress quotes) PP1 override, side by side */}
          <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:gap-10">
            <div>
              <label className="flex items-center gap-3 text-sm">
                <button type="button" onClick={() => setDiscountPercent(discountPercent > 0 ? 0 : 5)} className={`relative h-5 w-9 rounded-full transition-colors ${discountPercent > 0 ? "bg-primary" : "bg-muted"}`}>
                  <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white transition-transform ${discountPercent > 0 ? "left-[18px]" : "left-0.5"}`} />
                </button>
                Apply 5% discount
              </label>
              {discountPercent > 0 && (
                <p className="mt-1 text-xs text-muted-foreground">Full price: ${fmt(summary.fullPriceExGST)} ex GST — showing ${fmt(summary.targetExGST)} (saves ${fmt(summary.discount.amount)})</p>
              )}
            </div>
            {!isManualProgress && (
              <div className="flex-1">
                <label className="flex items-center gap-3 text-sm">
                  <button
                    type="button"
                    onClick={() => setPriceOverride(priceOverrideOn ? "" : String(Math.round((summary.override?.listExGST ?? summary.totalExGST) * 100) / 100))}
                    className={`relative h-5 w-9 rounded-full transition-colors ${priceOverrideOn ? "bg-primary" : "bg-muted"}`}
                  >
                    <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white transition-transform ${priceOverrideOn ? "left-[18px]" : "left-0.5"}`} />
                  </button>
                  Set quote total manually
                </label>
                {priceOverrideOn ? (
                  <div className="mt-3 rounded-lg border border-border bg-card p-4">
                    <label className="block text-xs font-medium text-muted-foreground mb-1">Negotiated total (ex GST)</label>
                    <div className="flex items-center gap-1.5">
                      <span className="text-muted-foreground">$</span>
                      <input
                        type="number" step="0.01" min="0" inputMode="decimal"
                        value={priceOverride}
                        onChange={(e) => setPriceOverride(e.target.value)}
                        className="block w-full rounded-md border border-border bg-input px-3 py-2 text-sm font-mono text-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
                      />
                    </div>
                    <p className="mt-1 text-[10px] text-muted-foreground">
                      inc GST ${fmt(priceOverrideNum * 1.1)}
                      {summary.override && (
                        <> · list ${fmt(summary.override.listExGST)} ex GST — {summary.override.saving >= 0 ? "saves" : "adds"} ${fmt(Math.abs(summary.override.saving))}</>
                      )}
                    </p>
                    <p className="mt-1 text-[10px] text-muted-foreground">Customer sees the list price struck through and this total. PP1 stays at cost; PP2 takes the difference.</p>
                    {priceOverrideError && <p className="mt-2 text-xs text-red-400">{priceOverrideError}</p>}
                  </div>
                ) : (
                  <p className="mt-1 text-xs text-muted-foreground">Negotiated a price? Type the agreed total and the quote shows it.</p>
                )}
              </div>
            )}
            {quoteType === "progress" && !isManualProgress && (
              <div className="flex-1">
                <label className="flex items-center gap-3 text-sm">
                  <button
                    type="button"
                    onClick={() => setPp1Override(pp1OverrideOn ? "" : String(Math.round(summary.pp1.total * 100) / 100))}
                    className={`relative h-5 w-9 rounded-full transition-colors ${pp1OverrideOn ? "bg-primary" : "bg-muted"}`}
                  >
                    <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white transition-transform ${pp1OverrideOn ? "left-[18px]" : "left-0.5"}`} />
                  </button>
                  Set PP1 manually
                </label>
                {pp1OverrideOn ? (
                  <div className="mt-3 rounded-lg border border-border bg-card p-4">
                    <div className="grid gap-4 sm:grid-cols-2">
                      <div>
                        <label className="block text-xs font-medium text-muted-foreground mb-1">PP1 — Due on Acceptance (ex GST)</label>
                        <div className="flex items-center gap-1.5">
                          <span className="text-muted-foreground">$</span>
                          <input
                            type="number" step="0.01" min="0" max={totalForSplit} inputMode="decimal"
                            value={pp1Override}
                            onChange={(e) => setPp1Override(e.target.value)}
                            className="block w-full rounded-md border border-border bg-input px-3 py-2 text-sm font-mono text-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
                          />
                        </div>
                        <p className="mt-1 text-[10px] text-muted-foreground">inc GST ${fmt(pp1OverrideNum * 1.1)}</p>
                      </div>
                      <div>
                        <p className="block text-xs font-medium text-muted-foreground mb-1">PP2 — Due on Completion (ex GST)</p>
                        <p className="rounded-md border border-dashed border-border px-3 py-2 text-sm font-mono">${fmt(Math.max(totalForSplit - pp1OverrideNum, 0))}</p>
                        <p className="mt-1 text-[10px] text-muted-foreground">inc GST ${fmt(Math.max(totalForSplit - pp1OverrideNum, 0) * 1.1)} — always the total less PP1</p>
                      </div>
                    </div>
                    {pp1OverrideError ? (
                      <p className="mt-3 text-xs text-red-500" role="alert">{pp1OverrideError}</p>
                    ) : (
                      <p className="mt-3 text-[11px] text-muted-foreground">
                        Quote total stays ${fmt(totalForSplit)} ex GST. Cost split would be PP1 ${fmt(summary.pp1.total)} / PP2 ${fmt(summary.pp2.total)}; this moves {pp1OverrideNum >= summary.pp1.total ? "+" : "−"}${fmt(Math.abs(pp1OverrideNum - summary.pp1.total))} into PP1.
                      </p>
                    )}
                  </div>
                ) : (
                  <p className="mt-1 text-[11px] text-muted-foreground">PP1 is cost recovery, PP2 the margin. Switch on to rebalance the two; the quote total never moves.</p>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Navigation — Next/Back walk the visible-step sequence so manual
          mode skips Rules cleanly in both directions. */}
      {(() => {
        const sequence = quoteMode === "manual"
          ? STEPS_MANUAL_DISPLAY.map((s) => s.idx)
          : STEPS.map((_, i) => i);
        const pos = sequence.indexOf(step);
        const prevStep = pos > 0 ? sequence[pos - 1] : null;
        const nextStep = pos >= 0 && pos < sequence.length - 1 ? sequence[pos + 1] : null;
        const isLast = pos === sequence.length - 1;
        return (
          <div className="flex items-center gap-3 mt-8 pt-4 border-t border-border">
            {prevStep !== null && (
              <button onClick={() => enterStep(prevStep)} className="rounded-md border border-border px-5 py-2 text-sm text-muted-foreground hover:text-foreground hover:bg-accent transition-colors">Back</button>
            )}
            <div className="flex-1" />
            {nextStep !== null && (() => {
              const blocked = step === 0 && !linkedJobId;
              return (
                <button
                  onClick={() => enterStep(nextStep)}
                  disabled={blocked}
                  title={blocked ? "Link this quote to a job to continue" : undefined}
                  className="rounded-md bg-primary px-5 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                >Next</button>
              );
            })()}
            {isLast && (
              <button onClick={handleSave} disabled={saving || labourWarnings.length > 0 || lintBlocking.length > 0} title={lintBlocking.length ? `${lintBlocking.length} check${lintBlocking.length === 1 ? "" : "s"} must be fixed or overridden with a reason` : undefined} className="rounded-md bg-primary px-6 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 transition-colors">
                {saving ? "Saving..." : "Save Quote"}
              </button>
            )}
          </div>
        );
      })()}
    </div>
  );
}

// ── Quoting v2 UI bits ──────────────────────────────────────────────────

function KitQuestions({ questions, onAnswer }: { questions: { component: KitComponent; kit: BOMItem; product: Product }[]; onAnswer: (componentId: string, value: boolean) => void }) {
  if (!questions.length) return null;
  return (
    <div className="mb-4 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3">
      <p className="mb-2 text-xs font-semibold text-amber-300">Kit questions — answer these and the parts are added for you</p>
      <div className="space-y-2">
        {questions.map((q) => (
          <div key={q.component.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span>{q.component.ask_prompt ?? `Include ${q.product.name}?`} <span className="text-xs text-muted-foreground">· {q.kit.product_name} · adds {q.product.name}</span></span>
            <span className="flex gap-1">
              <button type="button" onClick={() => onAnswer(q.component.id, true)} className="rounded-md border border-border px-3 py-1 text-xs hover:bg-accent">Yes</button>
              <button type="button" onClick={() => onAnswer(q.component.id, false)} className="rounded-md border border-border px-3 py-1 text-xs hover:bg-accent">No</button>
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function LintPanel({ findings, overrides, onOverride, onReloadPlan }: { findings: LintFinding[]; overrides: Record<string, string>; onOverride: (key: string, reason: string) => void; onReloadPlan?: () => void }) {
  const errors = findings.filter((f) => f.severity === "error");
  const warns = findings.filter((f) => f.severity === "warn");
  if (!findings.length) {
    return <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/5 px-4 py-3 text-sm text-emerald-300">Quote check passed — nothing missing that the rules know about.</div>;
  }
  return (
    <div className="space-y-3">
      {errors.length > 0 && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/5 p-4">
          <p className="text-sm font-semibold text-red-300">{errors.length} thing{errors.length === 1 ? "" : "s"} must be fixed before this quote can be saved or sent</p>
          <p className="mb-3 text-xs text-muted-foreground">Fix it on the BOM step, or write why it&apos;s fine — the reason is kept with the quote.</p>
          <div className="space-y-2">
            {errors.map((f) => {
              const k = findingKey(f);
              const reason = overrides[k] ?? "";
              return (
                <div key={k} className="rounded-md border border-border bg-card p-2">
                  <div className="flex items-start justify-between gap-2 text-sm"><span>{f.message}</span><span className="text-[10px] uppercase tracking-wide text-muted-foreground">{f.code}</span></div>
                  {f.fix?.kind === "reload_plan" && onReloadPlan && (
                    <button type="button" onClick={onReloadPlan} className="mt-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-xs font-medium text-amber-300 hover:bg-amber-500/20 transition-colors">
                      Reload counts from plan
                    </button>
                  )}
                  <input value={reason} onChange={(e) => onOverride(k, e.target.value)} placeholder="Override reason (leave blank to keep it blocking)" className={`mt-1 w-full rounded-md border px-2 py-1 text-xs ${reason.trim() ? "border-emerald-500/40 bg-emerald-500/5" : "border-border bg-background"}`} />
                </div>
              );
            })}
          </div>
        </div>
      )}
      {warns.length > 0 && (
        <details className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3">
          <summary className="cursor-pointer text-sm font-medium text-amber-300">{warns.length} warning{warns.length === 1 ? "" : "s"} worth a look</summary>
          <ul className="mt-2 space-y-1 text-xs text-muted-foreground">{warns.map((f) => <li key={findingKey(f)}>• {f.message} <span className="text-[10px] uppercase">{f.code}</span></li>)}</ul>
        </details>
      )}
    </div>
  );
}
