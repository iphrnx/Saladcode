// deno-lint-ignore-file no-explicit-any
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { sanitizeMenuTags } from "../_shared/menu-tags.ts";
import { guard } from "../_shared/auth.ts";
import { admin } from "../_shared/db.ts";
import { MENU_THEME_KEY, normaliseMenuTheme } from "../_shared/menu-theme.ts";
import { DEFAULT_ROLES } from "../_shared/permissions.ts";
import { body, json, preflight } from "../_shared/http.ts";
import { ONBOARDING_DRAFT_KEY } from "../_shared/settings-keys.ts";
import { effectiveDishBasePrice, normalizeStoredPortions } from "../_shared/portions.ts";

/**
 * /functions/v1/onboarding  (POST, owner session with settings.manage)
 *   Body: { restaurant, categories, menuItems, tables }
 *
 * Persists the restaurant details, categories, menu items, tables and default
 * roles/settings for the signed-in owner's tenant, then marks onboarding done.
 *
 * The tenant is always derived from the session — never from the request body.
 */

/** Default system roles seeded for every new tenant. */
/** Default settings seeded for a freshly onboarded restaurant. */
const DEFAULT_SETTINGS: Record<string, string> = {
  bill_footer: "Thank you for dining with us.",
  terms: "Prices inclusive of applicable taxes unless stated.",
};

/**
 * The setup draft, mirrored server-side so progress survives the email
 * confirmation gap and the device boundary. The browser draft in localStorage
 * is still the primary — this is the copy that lets a owner who confirms on
 * their phone and opens the laptop land on the exact step they stopped at.
 */

/** A settings value is a text column; a draft with photos can be large. */
const MAX_DRAFT_CHARS = 200_000;

/**
 * Drop the base64 images (the logo, extracted dish photos) from a draft that
 * is too large to store. The text — the part that took the owner real typing —
 * survives; the photos are re-addable, and the browser draft on the device
 * that had them keeps them anyway.
 */
function trimDraftImages(draft: Record<string, any>): void {
  if (draft.restaurant) draft.restaurant.logo = "";
  if (Array.isArray(draft.menu?.categories)) {
    draft.menu.categories = draft.menu.categories.map((c: any) => ({
      ...c,
      items: Array.isArray(c.items)
        ? c.items.map(({ image: _image, ...rest }: any) => rest)
        : c.items,
    }));
  }
}

Deno.serve(async (req: Request) => {
  const pf = preflight(req);
  if (pf) return pf;

  try {
    // Authenticate first so an anonymous request of *any* method fails closed
    // with 401 rather than leaking that only POST is routed.
    //
    // This was authenticated but ungated, which is not the same thing. A POST
    // rewrites the restaurant's profile, its settings, its categories, its menu
    // and its tables — every one of which is gated elsewhere — and marks setup
    // complete. So any staff PIN could rewrite the menu and finish setup for the
    // tenant. It is the owner's flow: the wizard is only reachable from the
    // owner shell, and the draft it resumes belongs to the owner who started it.
    // `settings.manage` is the key that already governs the settings it writes.
    const g = await guard(req, { permission: "settings.manage" });
    if (!g.ok) return g.response;
    if (g.session.kind !== "owner") {
      return json(req, { error: "Forbidden", required: "owner" }, 403);
    }

    const db = admin();

    const { data: profile, error: profileError } = await db
      .from("profiles")
      .select("*")
      .eq("id", g.session.subjectId)
      .maybeSingle();
    if (profileError) return json(req, { error: profileError.message }, 500);

    const tenantId = g.session.tenantId;

    // GET — the saved draft, so a fresh browser resumes where the owner left
    // off rather than at step 1.
    if (req.method === "GET") {
      if (!tenantId) return json(req, { draft: null });
      const { data: row, error } = await db
        .from("settings")
        .select("value")
        .eq("tenant_id", tenantId)
        .eq("key", ONBOARDING_DRAFT_KEY)
        .maybeSingle();
      if (error) return json(req, { error: error.message }, 500);
      if (!row?.value) return json(req, { draft: null });
      try {
        return json(req, { draft: JSON.parse(row.value) });
      } catch {
        // A draft that cannot be parsed is no draft at all.
        return json(req, { draft: null });
      }
    }

    // PUT — save the draft. Fire-and-forget from the client; best effort here.
    if (req.method === "PUT") {
      if (!tenantId) {
        return json(req, { error: "No restaurant to attach this draft to yet" }, 409);
      }
      const b = await body(req);
      const draft = (b as any)?.draft;
      if (
        !draft || typeof draft !== "object" || Array.isArray(draft) ||
        typeof draft.step !== "number"
      ) {
        return json(req, { error: "A draft with its step is required" }, 400);
      }
      let serialized = JSON.stringify(draft);
      if (serialized.length > MAX_DRAFT_CHARS) {
        trimDraftImages(draft);
        serialized = JSON.stringify(draft);
      }
      if (serialized.length > MAX_DRAFT_CHARS) {
        return json(req, { error: "Draft too large to save" }, 413);
      }
      const { error } = await db.rpc("save_tenant_onboarding_draft", { p_tenant: tenantId, p_value: serialized });
      if (error) return json(req, { error: error.message }, 500);
      return json(req, { ok: true });
    }

    if (req.method !== "POST") {
      return json(req, { error: "Method not allowed" }, 405);
    }

    const b = await body(req);
    const { restaurant, categories, menuItems, tables } = b as any;
    // Dishes that could not be saved because no price was ever readable for
    // them — reported in the response, never written as ₹0 rows.
    const skippedItems: string[] = [];

    if (!tenantId || !profile) return json(req, { error: "Restaurant not found" }, 404);
    const details: Record<string, unknown> = {};
    for (const [field, column] of Object.entries({ name: "name", tagline: "tagline", phone: "phone", email: "email", address: "address", currency: "currency", currencySymbol: "currency_symbol", logo: "logo" })) {
      if (restaurant?.[field]) details[column] = restaurant[field];
    }
    if (typeof restaurant?.taxRate === "number") details.tax_rate = restaurant.taxRate;
    if (typeof restaurant?.serviceCharge === "number") details.service_charge = restaurant.serviceCharge;
    const settings: Record<string, string> = { ...DEFAULT_SETTINGS };
    if (restaurant?.gstin) settings.gstin = String(restaurant.gstin).trim();
    if (restaurant?.fssai) settings.fssai = String(restaurant.fssai).trim();
    if (restaurant?.autoAcceptOrders !== undefined) settings.auto_accept_orders = String(Boolean(restaurant.autoAcceptOrders));
    if (restaurant?.autoBillPrint !== undefined) settings.auto_bill_print = String(Boolean(restaurant.autoBillPrint));
    settings[MENU_THEME_KEY] = normaliseMenuTheme(restaurant?.menuTheme);
    const cats = (Array.isArray(categories) ? categories : []).map((c: any, i: number) => ({
      id: c?.id ? String(c.id) : null, name: String(c?.name ?? "").trim(), sort_order: i,
    })).filter((c: any) => c.name);
    const items = (Array.isArray(menuItems) && cats.length ? menuItems : []).flatMap((item: any, i: number) => {
      const name = String(item?.name ?? "").trim();
      if (!name) return [];
      const portions = normalizeStoredPortions(item.variants ?? item.portions);
      if (!(Number.isFinite(Number(item.price)) && Number(item.price) > 0) && !portions) {
        skippedItems.push(name);
        return [];
      }
      const tags = sanitizeMenuTags(item.tags);
      if (item.veg && !tags.includes("VEG")) tags.push("VEG");
      const category = (item.categoryId && cats.find((c: any) => c.id === String(item.categoryId))) ||
        (item.category && cats.find((c: any) => c.name.toLowerCase() === String(item.category).toLowerCase())) || cats[0];
      return [{ name, category: category.name, description: item.description || null, image: item.image || null,
        price: effectiveDishBasePrice(item.price, portions), portions, tags: tags.join(","), sort_order: i }];
    });
    const { error } = await db.rpc("complete_tenant_onboarding", {
      p_tenant: tenantId, p_actor: g.session.subjectId,
      p_name: (typeof restaurant?.ownerName === "string" && restaurant.ownerName.trim()) || profile.name || g.session.name || String(restaurant?.name || "Owner"),
      p_email: g.session.email || profile.email,
      p_details: details, p_roles: DEFAULT_ROLES, p_settings: settings, p_categories: cats, p_items: items,
      p_table_count: typeof tables === "number" && tables > 0 ? Math.ceil(tables) : typeof tables === "number" ? 0 : 8,
    });
    if (error) return json(req, { error: error.message }, 500);

    return json(req, {
      success: true,
      tenantId,
      // Names of dishes that were not imported because no price was readable
      // anywhere for them. The preview normally prevents this — a non-empty
      // list means the owner approved items whose price was still missing.
      skippedItems: skippedItems.length > 0 ? skippedItems : undefined,
    });
  } catch (error: any) {
    console.error("Onboarding complete error:", error);
    return json(req, { error: error.message || "Failed to complete onboarding" }, 500);
  }
});
