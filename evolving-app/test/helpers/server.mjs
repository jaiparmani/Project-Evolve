import { dirname, resolve } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));

export async function startServer() {
  const { app } = await import(resolve(__dirname, "../../dist/server.js"));
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const address = server.address();
      const port = typeof address === "string" ? address : address.port;
      const base = `http://localhost:${port}`;
      resolve({ base, stop: () => server.close() });
    });
    server.on("error", reject);
  });
}