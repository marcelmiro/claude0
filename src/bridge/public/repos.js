// The repo list: the new-session picker shows it and History's repo chips rank by it.
import { signal } from "@preact/signals";
import { bridgeJson, saveBody, savedBody } from "./bridge-json.js";
import { traceCatch } from "./trace.js";

/** @typedef {import("../../types").RepoEntry} RepoEntry */

export const repos = signal(loadSavedRepos()); // null = loading, [] = loaded; hydrated from the last fetch

// The phone→VM link can stall a request for seconds while the bridge answers in ~1ms, so
// the picker paints the last-fetched list immediately and revalidates behind it; a failed
// refresh keeps the held list rather than blanking it.
/** @returns {RepoEntry[] | null} */
function loadSavedRepos() {
  try {
    /** @type {RepoEntry[] | null} */
    const saved = savedBody(localStorage.getItem("claude0-repos"));
    return Array.isArray(saved) ? saved : null;
  } catch (err) {
    traceCatch(err);
    return null;
  }
}

export async function refreshRepos() {
  try {
    const r = await fetch("/repos");
    if (!r.ok) throw new Error(String(r.status));
    /** @type {RepoEntry[]} */
    const list = await bridgeJson(r);
    repos.value = list;
    try {
      localStorage.setItem("claude0-repos", saveBody(list));
    } catch (err) {
      traceCatch(err);
      /* private mode / quota — persistence is best-effort */
    }
  } catch (err) {
    traceCatch(err);
    if (repos.value === null) repos.value = [];
  }
}
