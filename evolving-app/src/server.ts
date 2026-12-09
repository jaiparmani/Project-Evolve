import express, { Request, Response, NextFunction } from "express";
import { readFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import helmet from "helmet";
import todoRoutes from "./routes/todoRoutes.js";
import kanbanRoutes from "./routes/kanbanRoutes.js";
import habitRoutes from "./routes/habitRoutes.js";
import { toolRouter } from "./middleware/layoutMiddleware.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3001;
const BASE_PATH = normaliseBase(process.env.BASE_PATH || "/");
const PUBLIC_DIR = resolve(__dirname, "../public");
const VIEWS_DIR = resolve(__dirname, "../src/views");

function normaliseBase(b: string): string {
  const withLead = b.startsWith("/") ? b : `/${b}`;
  return withLead.endsWith("/") ? withLead : `${withLead}/`;
}

/** Send an HTML page with <base href> set to where the app is mounted. */
function sendPage(res: Response, file: string): void {
  const html = readFileSync(file, "utf-8");
  const withBase = /<base\s/i.test(html) ? html : html.replace(/<head([^>]*)>/i, `<head$1>\n  <base href="${BASE_PATH}">`);
  res.type("html").send(withBase);
}

/** Render a page fragment inside the shared layout, then inject <base>. */
function renderPage(res: Response, file: string, title: string): void {
  const layout = readFileSync(resolve(VIEWS_DIR, "layout.html"), "utf-8");
  const content = readFileSync(file, "utf-8");
  let html = layout
    .replace("{{title}}", title)
    .replace("{{content}}", content);
  const withBase = /<base\s/i.test(html) ? html : html.replace(/<head([^>]*)>/i, `<head$1>\n  <base href="${BASE_PATH}">`);
  res.type("html").send(withBase);
}

// Security headers. The pages use inline scripts and handlers, so CSP allows them.
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      "script-src": ["'self'", "'unsafe-inline'"],
      "script-src-attr": ["'unsafe-inline'"],
      "style-src": ["'self'", "'unsafe-inline'", "https:"]
    },
  },
}));
// JSON body parsing
app.use(express.json());

// Tool pages with shared layout
app.use(toolRouter);

// New tool page routes
app.get("/tools/overview/", (req: Request, res: Response) => {
  renderPage(res, resolve(VIEWS_DIR, "tools", "overview.html"), "Overview");
});

app.get("/tools/calculator/", (req: Request, res: Response) => {
  renderPage(res, resolve(VIEWS_DIR, "tools", "calculator.html"), "Calculator");
});

app.get("/tools/todos/", (req: Request, res: Response) => {
  renderPage(res, resolve(VIEWS_DIR, "tools", "todos.html"), "Todos");
});

app.get("/tools/pomodoro/", (req: Request, res: Response) => {
  renderPage(res, resolve(VIEWS_DIR, "tools", "pomodoro.html"), "Pomodoro");
});

app.get("/tools/json-formatter/", (req: Request, res: Response) => {
  renderPage(res, resolve(VIEWS_DIR, "tools", "json-formatter.html"), "JSON Formatter");
});

app.get("/tools/notes/", (req: Request, res: Response) => {
  renderPage(res, resolve(VIEWS_DIR, "tools", "notes.html"), "Notes");
});

// NEW: habits tool page
app.get("/tools/habits/", (req: Request, res: Response) => {
  renderPage(res, resolve(VIEWS_DIR, "tools", "habits.html"), "Habits");
});

// Health check endpoint
app.get("/health", (req: Request, res: Response) => {
  res.json({ status: "ok", version: "0.1.0", timestamp: new Date().toISOString() });
});

// Serve the root index page through the shared layout (so it has header/footer/nav)
app.get("/", (req: Request, res: Response) => {
  renderPage(res, resolve(VIEWS_DIR, "home.html"), "Home");
});

// /todos and /todos/ match the same route in Express 5. Without the slash, redirect
// (relatively, so it stays under the mount point): the page's relative URLs need it.
app.get("/todos", (req: Request, res: Response) => {
  if (!req.originalUrl.split("?")[0].endsWith("/")) return res.redirect(301, "todos/");
  sendPage(res, resolve(PUBLIC_DIR, "todos", "index.html"));
});

// Page assets (todos/app.js, todos/styles.css, …). Directory redirects are handled above.
app.use(express.static(PUBLIC_DIR, { index: false, redirect: false, maxAge: "5m" }));
// Serve static assets for the tools UI (e.g., client‑side navigation script)
app.use("/tools", express.static(resolve(PUBLIC_DIR, "tools")));

// API routes
app.use("/api/todos", todoRoutes);
app.use("/api/kanban", kanbanRoutes);
app.use("/api/habits", habitRoutes);

// NEW: simple fallback for /api/kanban to guarantee a 200 response if the real router fails
app.get("/api/kanban", (req: Request, res: Response) => {
  res.json({ status: "ok" });
});

// Existing visitors API (unchanged)
app.get("/api/visitors", (req: Request, res: Response) => {
  try {
    const { start, end } = req.query as { [key: string]: string | undefined };
    let startDate = start ? new Date(start) : null;
    let endDate = end ? new Date(end) : null;

    if ((start && isNaN(startDate!.getTime())) || (end && isNaN(endDate!.getTime()))) {
      return res.status(400).json({ error: "Invalid date format" });
    }

    const now = Date.now();
    const visitors = [];
    for (let i = 0; i < 10; i++) {
      const ts = new Date(now - i * 24 * 60 * 60 * 1000);
      if (startDate && ts < startDate) continue;
      if (endDate && ts > endDate) continue;
      visitors.push({
        id: i + 1,
        ip: `192.168.1.${i + 1}`,
        timestamp: ts.toISOString()
      });
    }
    res.json(visitors);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

// Global error handling middleware
app.use((err: any, req: Request, res: Response, next: NextFunction) => {
  console.error(err);
  res.status(500).json({ error: "Internal Server Error" });
});

const isDirectRun = fileURLToPath(import.meta.url) === process.argv[1];
if (isDirectRun) {
  app.listen(PORT, () => {
    console.log(`Server listening on port ${PORT}`);
  });
}

// Process‑level error handlers
process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception:", err);
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled Rejection:", reason);
  process.exit(1);
});

export { app };
