// POST /api/contact
//
// Contact form submission handler. Validates the payload and emails info@
// (via ADMIN_NOTIFY_EMAIL) with the message. No auto-reply to the visitor:
// bots typed random addresses into the form and we were emailing strangers.
//
// Spam defences (any hit is dropped silently with a normal 200 so bots
// can't tell they were blocked; each drop is logged as "[contact] dropped"):
//   1. Honeypot: `website` is a hidden field people never see or fill in.
//   2. Timing: the page sends `elapsedMs` since the form loaded. Missing
//      (posted straight to the API, skipping the page) or under 3s = bot.
//   3. Per-IP limit: 3 sends per 10 minutes, per warm function instance.
//   4. Cloudflare Turnstile ("Verify you are human"). A failed check returns
//      400 verification_failed so a real person sees why. Skipped while
//      TURNSTILE_SECRET_KEY is unset; set it together with the site's
//      VITE_TURNSTILE_SITE_KEY.

import { sendEmail } from "./_lib/email";

const ADMIN_EMAIL = process.env.ADMIN_NOTIFY_EMAIL ?? "";
const TURNSTILE_SECRET = process.env.TURNSTILE_SECRET_KEY ?? "";

type ReqLike = {
  method?: string;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
};
type ResLike = {
  setHeader: (k: string, v: string) => void;
  status: (c: number) => ResLike;
  json: (b: unknown) => ResLike;
};

interface Payload {
  name?: string;
  email?: string;
  subject?: string;
  message?: string;
  website?: string;
  elapsedMs?: number;
  turnstileToken?: string;
}

const MIN_ELAPSED_MS = 3_000;
const RATE_WINDOW_MS = 10 * 60_000;
const RATE_MAX = 3;
const recentByIp = new Map<string, number[]>();

function rateLimited(ip: string) {
  const now = Date.now();
  const hits = (recentByIp.get(ip) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  hits.push(now);
  recentByIp.set(ip, hits);
  return hits.length > RATE_MAX;
}

async function turnstilePassed(token: string, ip: string) {
  if (!token) return false;
  try {
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret: TURNSTILE_SECRET, response: token, remoteip: ip }),
    });
    const data = (await r.json()) as { success?: boolean };
    return data.success === true;
  } catch (err) {
    console.error("[contact] turnstile verify request failed", err);
    return false;
  }
}

function clientIp(req: ReqLike) {
  const fwd = req.headers?.["x-forwarded-for"];
  const first = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(",")[0]?.trim();
  return first || "unknown";
}

export default async function handler(req: ReqLike, res: ResLike) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "method_not_allowed" });
  }

  const p = (req.body ?? {}) as Payload;
  const name = String(p.name ?? "").trim();
  const email = String(p.email ?? "").trim();
  const subject = String(p.subject ?? "").trim();
  const message = String(p.message ?? "").trim();

  if (!name || name.length < 2) return res.status(400).json({ error: "name_required" });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: "email_invalid" });
  if (!subject || subject.length < 2) return res.status(400).json({ error: "subject_required" });
  if (!message || message.length < 10) return res.status(400).json({ error: "message_too_short" });

  // Spam checks run after validation so bots see the same errors as people.
  const ip = clientIp(req);
  const elapsed = Number(p.elapsedMs);
  const dropReason = String(p.website ?? "").trim()
    ? "honeypot"
    : !Number.isFinite(elapsed) || elapsed < MIN_ELAPSED_MS
      ? "too_fast_or_no_page"
      : rateLimited(ip)
        ? "rate_limited"
        : null;
  if (dropReason) {
    console.warn(`[contact] dropped (${dropReason})`, { ip, email, subject: subject.slice(0, 80) });
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({ ok: true });
  }

  if (TURNSTILE_SECRET && !(await turnstilePassed(String(p.turnstileToken ?? ""), ip))) {
    console.warn("[contact] dropped (turnstile_failed)", { ip, email, subject: subject.slice(0, 80) });
    return res.status(400).json({ error: "verification_failed" });
  }

  if (!ADMIN_EMAIL) {
    console.error("[contact] ADMIN_NOTIFY_EMAIL not configured — dropping submission on the floor");
    return res.status(500).json({ error: "not_configured" });
  }

  // 1. Send the submission to info@brickengaged.org.
  const adminSubject = `Website enquiry · ${subject}`;
  const adminText = [
    `New website enquiry from ${name} <${email}>`,
    ``,
    `Subject: ${subject}`,
    ``,
    message,
    ``,
    `---`,
    `Reply directly to this email to answer them (their address is in the Reply-To header).`,
  ].join("\n");

  const adminHtml = `
<!doctype html>
<html>
  <body style="margin:0;padding:0;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f8fafc;padding:32px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="560" cellspacing="0" cellpadding="0" style="background:#ffffff;border-radius:18px;overflow:hidden;border:1px solid #e2e8f0;">
            <tr>
              <td style="background:#1E293B;padding:22px 28px;color:#ffffff;">
                <div style="font-size:11px;letter-spacing:.18em;text-transform:uppercase;color:#ffe527;font-weight:800;">Website enquiry</div>
                <div style="font-size:20px;font-weight:900;margin-top:4px;letter-spacing:-.02em;">${escape(subject)}</div>
              </td>
            </tr>
            <tr>
              <td style="padding:22px 28px 4px;font-size:15px;line-height:1.55;">
                From <strong>${escape(name)}</strong>
                &lt;<a href="mailto:${escape(email)}" style="color:#1E293B;">${escape(email)}</a>&gt;
              </td>
            </tr>
            <tr>
              <td style="padding:8px 28px 20px;">
                <div style="background:#f1f5f9;border-radius:12px;padding:16px 20px;font-size:15px;line-height:1.6;white-space:pre-wrap;">${escape(message)}</div>
              </td>
            </tr>
            <tr>
              <td style="padding:0 28px 24px;font-size:13px;color:#64748b;line-height:1.55;">
                Just hit reply to answer them directly — the reply-to on this email is set to ${escape(email)}.
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;

  try {
    await sendEmail({
      to: ADMIN_EMAIL,
      subject: adminSubject,
      html: adminHtml,
      text: adminText,
      replyTo: { email, name },
    });
  } catch (err) {
    console.error("[contact] admin email failed", err);
    return res.status(500).json({ error: "send_failed" });
  }

  res.setHeader("Cache-Control", "no-store");
  return res.status(200).json({ ok: true });
}

function escape(s: string) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
