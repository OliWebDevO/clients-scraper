import type { SupabaseClient } from "@supabase/supabase-js";
import { ImapFlow } from "imapflow";
import { simpleParser, type ParsedMail } from "mailparser";
import { SENDER } from "@/lib/prospect";

const FIRST_SYNC_SINCE = new Date("2026-11-10"); // start of the automatic outreach
const FREE_MAILBOX = /^(gmail|googlemail|hotmail|outlook|live|msn|yahoo|icloud|me|aol|gmx|proton|protonmail|skynet|telenet|proximus|scarlet|voo|orange)\./i;
const AUTO_SUBJECT =
  /absen|out of office|automatic reply|auto(matic)?[- ]?reply|réponse automatique|reponse automatique|automatisch antwoord|afwezig|accusé de réception|accuse de reception|abwesenheit/i;
// Where the quoted earlier message starts: everything from there on is cut
const QUOTE_START =
  /^(>|le .+ a écrit\s*:|on .+ wrote\s*:|op .+ schreef\s*:|-{2,}\s*(original message|message d'origine|message du)|de\s*:\s|from\s*:\s|envoyé\s*:|sent\s*:|_{10,})/i;
// "Le mer. 25 nov. 2026 à 16:07, Oliver … a écrit :" wrapped over two lines: the date line alone starts the quote
const QUOTE_DATE_LINE = /^(le|on|op|am)\s.*\d{4}.*\d{1,2}[:h.]\d{2}/i;
// Unsubscribe request (Apple Mail "stop", "désinscrire"…): the address goes on the opt-out list
const UNSUBSCRIBE = /^\s*(stop|unsubscribe|désinscri|desinscri|se désabonner|afmelden|uitschrijven)/i;

type SyncState = { uid_validity: string; last_uid: number; checked_at?: string; last_error?: string };

/** The prospect's own words, without the quoted thread below */
function replyText(text: string): string {
  const lines = text
    .replace(/\r\n/g, "\n")
    // "…AuroreLe 25 novembre 2026 à 13:08, Oliver … a écrit :" glued to the signature (HTML-only mails)
    .replace(/(Le|On|Op)\s[^\n]{5,200}?(a écrit|wrote|schreef)\s*:[\s\S]*$/, "")
    .split("\n");
  const cut = lines.findIndex((line) => QUOTE_START.test(line.trim()) || QUOTE_DATE_LINE.test(line.trim()));
  return (cut === -1 ? lines : lines.slice(0, cut)).join("\n").trim().slice(0, 20000);
}

function isAutoReply(mail: ParsedMail): boolean {
  const header = (name: string) => String(mail.headers.get(name) ?? "").toLowerCase();
  const autoSubmitted = header("auto-submitted");
  return (
    (autoSubmitted !== "" && autoSubmitted !== "no") ||
    mail.headers.has("x-autoreply") ||
    mail.headers.has("x-autorespond") ||
    /auto_reply|bulk|junk/.test(header("precedence")) ||
    AUTO_SUBJECT.test(mail.subject ?? "")
  );
}

/** Business we emailed at this address (or, for a company domain, at another address of the same domain) */
async function matchBusiness(supabase: SupabaseClient, from: string): Promise<{ businessId: string; recipient: string } | null> {
  const found = async (pattern: string) => {
    const { data } = await supabase
      .from("sent_emails")
      .select("business_id, recipient_email")
      .ilike("recipient_email", pattern)
      .not("business_id", "is", null)
      .order("sent_at", { ascending: false })
      .limit(1);
    return data?.[0] ? { businessId: data[0].business_id as string, recipient: (data[0].recipient_email as string).trim().toLowerCase() } : null;
  };
  const escape = (s: string) => s.replace(/[\\%_]/g, "\\$&");
  const exact = await found(escape(from));
  if (exact) return exact;

  const [local = "", domain = ""] = from.split("@");
  if (!domain) return null;
  if (!FREE_MAILBOX.test(domain)) return found(`%@${escape(domain)}`);
  // mchomeconstruct@gmail.com answering for info@mchomeconstruct.be (info@ forwarded to a Gmail)
  return local.length >= 5 ? found(`%@${escape(local)}.%`) : null;
}

/**
 * Read the new messages of the webdev@ inbox (without marking them as read), keep the ones sent by a
 * prospect we emailed, and mark that business as "replied": no follow-up goes out after a reply.
 */
export async function syncReplies(supabase: SupabaseClient): Promise<{ checked: number; saved: number; error?: string }> {
  const password = process.env.IMAP_PASSWORD;
  const { data: setting } = await supabase.from("settings").select("value").eq("key", "replies_sync").maybeSingle();
  const state = (setting?.value as SyncState | undefined) ?? null;
  // Shown on the Réponses page, so a broken connection never goes unnoticed
  const fail = async (message: string) => {
    await supabase
      .from("settings")
      .upsert({ key: "replies_sync", value: { ...(state ?? { uid_validity: "", last_uid: 0 }), last_error: message, checked_at: new Date().toISOString() } }, { onConflict: "key" });
    return { checked: 0, saved: 0, error: message };
  };
  if (!password) return fail("IMAP_PASSWORD manquant dans le .env du serveur");

  const client = new ImapFlow({
    host: process.env.IMAP_HOST || "imap.hostinger.com",
    port: 993,
    secure: true,
    auth: { user: process.env.IMAP_USER || SENDER.email, pass: password },
    logger: false,
  });

  let checked = 0;
  let saved = 0;
  try {
    await client.connect();
  } catch (err) {
    return fail(`Connexion à la boîte impossible : ${err instanceof Error ? err.message : String(err)}`);
  }
  const lock = await client.getMailboxLock("INBOX");
  try {
    const mailbox = client.mailbox;
    const uidValidity = mailbox ? String(mailbox.uidValidity) : "";
    const lastUid = state && state.uid_validity === uidValidity ? state.last_uid : 0;
    const found = await client.search(lastUid ? { uid: `${lastUid + 1}:*` } : { since: FIRST_SYNC_SINCE }, { uid: true });
    const uids = (found || []).filter((uid) => uid > lastUid);
    let maxUid = lastUid;

    if (uids.length) {
      for await (const message of client.fetch(uids, { uid: true, source: true }, { uid: true })) {
        checked++;
        maxUid = Math.max(maxUid, message.uid);
        if (!message.source) continue;
        const mail = await simpleParser(message.source);
        const from = mail.from?.value[0]?.address?.trim().toLowerCase();
        if (!from || from === SENDER.email) continue;

        const unsubscribe = UNSUBSCRIBE.test(mail.subject ?? "") || UNSUBSCRIBE.test(replyText(mail.text || ""));
        // "stop info@x.be" (List-Unsubscribe subject): the address we emailed, whatever mailbox clicked
        const named = unsubscribe ? mail.subject?.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/)?.[0]?.toLowerCase() : undefined;
        const match = (named && (await matchBusiness(supabase, named))) || (await matchBusiness(supabase, from));
        if (unsubscribe) {
          // Never lose a "stop", even one we can't tie to a business
          const reason = `Désinscription par mail (${new Date().toISOString().slice(0, 10)})`;
          const emails = [...new Set([from, named, match?.recipient].filter((e): e is string => !!e))];
          await supabase.from("email_optouts").upsert(emails.map((email) => ({ email, reason })), { onConflict: "email" });
          if (match) await supabase.from("businesses").update({ do_not_contact: true }).eq("id", match.businessId);
          else console.warn(`Unsubscribe from ${from} matched no prospect: opted out anyway`);
        }
        if (!match) continue; // not a prospect: the rest of the inbox is none of the app's business
        const { businessId } = match;
        const autoReply = !unsubscribe && isAutoReply(mail);
        const { error } = await supabase.from("prospect_replies").upsert(
          {
            message_id: mail.messageId || `uid-${uidValidity}-${message.uid}`,
            business_id: businessId,
            from_email: from,
            from_name: mail.from?.value[0]?.name || null,
            subject: mail.subject || null,
            body: replyText(mail.text || ""),
            received_at: (mail.date ?? new Date()).toISOString(),
            auto_reply: autoReply,
            status: autoReply || unsubscribe ? "handled" : "new",
          },
          { onConflict: "message_id", ignoreDuplicates: true }
        );
        if (error) throw new Error(error.message);
        saved++;
        // An out-of-office is not an answer: the follow-up may still go out
        if (!autoReply) await supabase.from("businesses").update({ replied: true }).eq("id", businessId);
      }
    }

    await supabase
      .from("settings")
      .upsert(
        { key: "replies_sync", value: { uid_validity: uidValidity, last_uid: maxUid, checked_at: new Date().toISOString() } },
        { onConflict: "key" }
      );
  } catch (err) {
    return fail(`Lecture de la boîte interrompue : ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    lock.release();
    await client.logout().catch(() => {});
  }
  return { checked, saved };
}
