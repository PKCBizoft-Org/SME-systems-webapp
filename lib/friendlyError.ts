// Turns an error from the database, the network or our own code into a sentence staff can act on.
// Messages we wrote ourselves (thrown in code or raised by our database functions) pass through;
// technical ones (SQL states, policy names, schema details) become plain words, so no page shows
// database internals to staff.

type ErrorLike = { message?: unknown; code?: unknown; details?: unknown; hint?: unknown };

const NETWORK = /failed to fetch|networkerror|network request failed|load failed|fetch failed|econn|enotfound|timed? ?out|socket hang up/i;
const SESSION = /jwt|refresh token|not authenticated|auth session missing|session (has )?expired|invalid claim/i;
const PERMISSION = /permission denied|row-level security|row level security|insufficient_privilege/i;
const SCHEMA = /relation .* does not exist|column .* does not exist|function .* does not exist|could not find the .* in the schema cache|schema cache/i;
// Words that only show up in technical messages.
const TECHNICAL = /violates|constraint|duplicate key|null value in column|invalid input syntax|syntax error|sqlstate|pgrst|postgres|supabase|plpgsql|relation "|column "|schema|rpc|uuid|jsonb?|42[0-9]{3}|23[0-9]{3}|22P02|stack|undefined|TypeError|ReferenceError|Cannot read propert/i;

function read(err: unknown): { message: string; code: string } {
  if (typeof err === "string") return { message: err, code: "" };
  if (err && typeof err === "object") {
    const e = err as ErrorLike;
    return {
      message: typeof e.message === "string" ? e.message : "",
      code: typeof e.code === "string" ? e.code : "",
    };
  }
  return { message: "", code: "" };
}

/** A plain-language message for any error. `fallback` is used when nothing better is known. */
export function friendlyError(err: unknown, fallback = "Something went wrong. Please try again."): string {
  const { message, code } = read(err);
  const text = message.trim();

  if (NETWORK.test(text)) return "Can't reach the server. Check your internet connection and try again.";
  if (SESSION.test(text) || code === "PGRST301" || code === "PGRST302") {
    return "Your session has ended. Please sign in again.";
  }
  if (code === "42501" || PERMISSION.test(text)) {
    return "You don't have permission to do this. Ask your admin if you need access.";
  }
  if (code === "23505" || /duplicate key/i.test(text)) return "That already exists, so it was not saved again.";
  if (code === "23503" || /foreign key/i.test(text)) {
    return "This is still linked to other records, so it can't be changed or removed.";
  }
  if (code === "23502" || /null value in column/i.test(text)) return "Some required details are missing.";
  if (code === "23514" || /check constraint/i.test(text)) return "One of the values isn't allowed. Check the form and try again.";
  if (code === "22P02" || code === "22007" || code === "22008" || /invalid input syntax/i.test(text)) {
    return "One of the values is in the wrong format. Check the form and try again.";
  }
  if (code === "PGRST116" || /multiple \(or no\) rows|contains 0 rows/i.test(text)) {
    return "That record wasn't found. It may have been removed. Refresh the page and try again.";
  }
  if (code === "57014" || /statement timeout|canceling statement/i.test(text)) return "That took too long. Please try again.";
  if (code === "42P01" || code === "42703" || code === "42883" || /^PGRST2/.test(code) || SCHEMA.test(text)) {
    return "This part of the system isn't ready yet. Please contact BIZOFT support.";
  }

  // Our own messages (from code or `raise exception` in our functions) are already written for people.
  if (text && !TECHNICAL.test(text) && text.length <= 300) return text;
  return fallback;
}
