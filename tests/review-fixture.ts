// Mirror the public structure of a private card click in isolated tests.
type Page = { id: string; subject: string; body: string; files: { ref: string | number }[] };
export function pageEdits(r: { pages: Page[] }, bodies?: string[]) {
  return r.pages.map(({ id, subject, body, files }, index) => ({
    id,
    subject,
    body: bodies?.[index] ?? body,
    files: files.map((f) => f.ref),
  }));
}
export function dispatch(r: { token: string; pages: Page[] }, ...bodies: string[]) {
  return {
    token: r.token,
    action: "dispatch",
    edits: pageEdits(r, bodies.length === 1 ? r.pages.map(() => bodies[0]) : bodies),
  };
}
