// Single gate for the window-level test/debug seams
// (`window.__simEditorTestUtils` in App.jsx, `window.__collab` in
// useCollabSession.js).
//
// On in the Vite dev server, and in a production build made with
// VITE_E2E=1 — the build Playwright serves via `vite preview` when
// E2E_BUILD=production (see playwright.config.js). That lets the E2E suite
// run against real production output: no React.StrictMode double-invoke,
// bundled chunks. An ordinary `npm run build` leaves VITE_E2E unset, so a
// shipped build never exposes either global.
//
// Written without optional chaining on purpose: Vite only substitutes the
// literal `import.meta.env.X` form at build time, and that substitution is
// what lets the bundler drop the seam code from an ordinary build entirely.
export const TEST_SEAMS_ENABLED =
  import.meta.env.DEV || import.meta.env.VITE_E2E === '1';
