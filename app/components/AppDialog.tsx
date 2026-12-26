"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import styles from "./yes-no-dialog.module.css";

// The site's own replacement for the browser's confirm / alert / prompt boxes ("bizoftph.com says…").
// Call appConfirm / appAlert / appPrompt from any client code and await the answer; <AppDialogHost />
// (in the root layout) shows one question at a time. Escape or a click outside counts as Cancel.

type Request =
  | { kind: "confirm"; title: string; message?: string; yes: string; no: string; danger?: boolean; resolve: (v: boolean) => void }
  | { kind: "alert"; title: string; message?: string; ok: string; resolve: () => void }
  | {
      kind: "prompt";
      title: string;
      message?: string;
      label?: string;
      initial: string;
      placeholder?: string;
      inputMode?: "text" | "numeric" | "decimal";
      required?: boolean;
      yes: string;
      no: string;
      resolve: (v: string | null) => void;
    };

const queue: Request[] = [];
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
const current = () => queue[0] ?? null;

function push(request: Request) {
  queue.push(request);
  emit();
}

function finish() {
  queue.shift();
  emit();
}

/** Yes / No question. Resolves true for Yes. */
export function appConfirm(
  message: string,
  options: { title?: string; yes?: string; no?: string; danger?: boolean } = {},
): Promise<boolean> {
  return new Promise((resolve) =>
    push({
      kind: "confirm",
      title: options.title ?? "Are you sure?",
      message,
      yes: options.yes ?? "Yes",
      no: options.no ?? "Cancel",
      danger: options.danger,
      resolve,
    }),
  );
}

/** A message with one OK button. */
export function appAlert(message: string, options: { title?: string; ok?: string } = {}): Promise<void> {
  return new Promise((resolve) =>
    push({ kind: "alert", title: options.title ?? "Done", message, ok: options.ok ?? "OK", resolve }),
  );
}

/** Asks for one line of text. Resolves null when cancelled. */
export function appPrompt(
  message: string,
  options: {
    title?: string;
    label?: string;
    initial?: string;
    placeholder?: string;
    inputMode?: "text" | "numeric" | "decimal";
    required?: boolean;
    yes?: string;
    no?: string;
  } = {},
): Promise<string | null> {
  return new Promise((resolve) =>
    push({
      kind: "prompt",
      title: options.title ?? "One more thing",
      message,
      label: options.label,
      initial: options.initial ?? "",
      placeholder: options.placeholder,
      inputMode: options.inputMode,
      required: options.required,
      yes: options.yes ?? "OK",
      no: options.no ?? "Cancel",
      resolve,
    }),
  );
}

export function AppDialogHost() {
  const request = useSyncExternalStore(subscribe, current, () => null);
  if (!request) return null;
  // A new key per question so the text box starts fresh each time.
  return <DialogBox key={queue.length + request.title + (request.message ?? "")} request={request} />;
}

function DialogBox({ request }: { request: Request }) {
  const [value, setValue] = useState(request.kind === "prompt" ? request.initial : "");
  const inputRef = useRef<HTMLInputElement>(null);

  const cancel = () => {
    if (request.kind === "confirm") request.resolve(false);
    else if (request.kind === "prompt") request.resolve(null);
    else request.resolve();
    finish();
  };
  const accept = () => {
    if (request.kind === "confirm") request.resolve(true);
    else if (request.kind === "prompt") {
      if (request.required && !value.trim()) {
        inputRef.current?.focus();
        return;
      }
      request.resolve(value);
    } else request.resolve();
    finish();
  };

  const cancelRef = useRef(cancel);
  useEffect(() => {
    cancelRef.current = cancel;
  });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancelRef.current();
    };
    window.addEventListener("keydown", onKey);
    if (request.kind === "prompt") inputRef.current?.select();
    return () => window.removeEventListener("keydown", onKey);
  }, [request.kind]);

  return (
    <div className={styles.backdrop} onMouseDown={cancel}>
      <section
        className={styles.box}
        role={request.kind === "alert" ? "dialog" : "alertdialog"}
        aria-modal="true"
        aria-labelledby="app-dialog-title"
        aria-describedby={request.message ? "app-dialog-message" : undefined}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <h2 id="app-dialog-title">{request.title}</h2>
        {request.message ? <p id="app-dialog-message">{request.message}</p> : null}
        {request.kind === "prompt" ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              accept();
            }}
          >
            <label className={styles.field}>
              {request.label ? <span>{request.label}</span> : null}
              <input
                ref={inputRef}
                value={value}
                placeholder={request.placeholder}
                inputMode={request.inputMode}
                onChange={(event) => setValue(event.target.value)}
                autoFocus
              />
            </label>
          </form>
        ) : null}
        <footer>
          {request.kind !== "alert" ? (
            <button type="button" className={styles.no} onClick={cancel} autoFocus={request.kind === "confirm"}>
              {request.no}
            </button>
          ) : null}
          <button
            type="button"
            className={`${styles.yes} ${request.kind === "confirm" && request.danger ? styles.danger : ""}`}
            onClick={accept}
            autoFocus={request.kind === "alert"}
          >
            {request.kind === "alert" ? request.ok : request.yes}
          </button>
        </footer>
      </section>
    </div>
  );
}
