// src/middleware/layoutMiddleware.ts
import express from "express";
import { resolve, dirname } from "path";
import { readFileSync, existsSync } from "fs";
import { fileURLToPath } from "url";
import type { Request, Response, NextFunction } from "express";

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Resolve the directory that contains the HTML view fragments.
 * When the code runs from the compiled "dist" folder, "__dirname" points to
 * "dist/middleware". The view files live in "src/views" (project root).
 */
function getViewsDir(): string {
  return resolve(__dirname, "..", "..", "src", "views");
}

function normaliseBase(b: string): string {
  const withLead = b.startsWith("/") ? b : `/${b}`;
  return withLead.endsWith("/") ? withLead : `${withLead}/`;
}

function getBasePath(): string {
  return normaliseBase(process.env.BASE_PATH || "/");
}

/** Human-readable titles for each tool, used to fill the {{title}} placeholder. */
const TOOL_TITLES: Record<string, string> = {
  overview: "Overview",
  calculator: "Calculator",
  pomodoro: "Pomodoro Timer",
  notes: "Notes",
  habits: "Habits",
};

/**
 * Send a page fragment wrapped with the shared layout.
 * The layout contains a "{{content}}" placeholder that will be replaced by the
 * fragment HTML and a "{{title}}" placeholder replaced by the tool title.
 * Additionally the navigation link that corresponds to the current tool
 * receives the "active" CSS class.
 */
function sendPageWithLayout(res: Response, pagePath: string, toolName: string): void {
  const viewsDir = getViewsDir();
  const layoutPath = resolve(viewsDir, "layout.html");
  const layout = readFileSync(layoutPath, "utf8");
  const page = readFileSync(pagePath, "utf8");

  // Insert the page fragment into the layout.
  let html = layout.replace("{{content}}", page);

  // Fill the page title placeholder.
  html = html.replace("{{title}}", TOOL_TITLES[toolName] || toolName);

  // Inject <base href> if the layout does not already contain one.
  // The base path comes from BASE_PATH env (defaults to "/") so the app
  // works both under /app/ in production and at / in tests.
  if (!/<base\s/i.test(html)) {
    const basePath = getBasePath();
    html = html.replace(/<head([^>]*)>/i, `<head$1>\n  <base href="${basePath}">`);
  }

  // Highlight the active navigation link.
  const navId = `id="nav-${toolName}"`;
  const navActive = `id="nav-${toolName}" class="active"`;
  html = html.replace(navId, navActive);

  res.type("html").send(html);
}

const router = express.Router();

// Redirect /tools (no trailing slash) to /tools/ so relative URLs resolve.
router.get("/tools", (req: Request, res: Response) => {
  if (!req.originalUrl.split("?")[0].endsWith("/")) {
    return res.redirect(301, "tools/");
  }
  res.redirect(301, "tools/overview/");
});

router.get("/tools/:tool/", (req: Request, res: Response, next: NextFunction) => {
  const tool = String(req.params.tool);
  const viewsDir = getViewsDir();

  // Params containing a dot (e.g. "habits.js") are static assets; let express.static handle them.
  if (tool.includes(".")) {
    return next();
  }

  const pagePath = resolve(viewsDir, "tools", `${tool}.html`);

  if (existsSync(pagePath)) {
    sendPageWithLayout(res, pagePath, tool);
  } else {
    next();
  }
});

export { router as toolRouter };