// Starts the Play simulator and the app against a LOCAL Supabase:
//   npx supabase start     (once; needs Docker)
//   pnpm sim               → http://localhost:3100
// Nothing here touches the hosted Supabase project or Google.
import { execSync, spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const workdir = process.env.SUPABASE_WORKDIR ?? root;
const port = process.env.PORT ?? "3100";
const simulator = "http://127.0.0.1:4010";

const status = Object.fromEntries(
    execSync("npx -y supabase status -o env", { cwd: workdir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
        .split(/\r?\n/)
        .map((line) => line.match(/^([A-Z_]+)="?(.*?)"?$/))
        .filter(Boolean)
        .map((m) => [m[1], m[2]]),
);
if (!/^http:\/\/(127\.0\.0\.1|localhost):/.test(status.API_URL ?? "")) {
    throw new Error("No local Supabase found. Run `npx supabase start` first.");
}

const env = {
    ...process.env,
    PLAY_SIMULATOR_URL: simulator,
    NEXT_PUBLIC_SUPABASE_URL: status.API_URL,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: status.ANON_KEY ?? status.PUBLISHABLE_KEY,
    SUPABASE_SECRET_KEY: status.SERVICE_ROLE_KEY ?? status.SECRET_KEY,
    NEXT_PUBLIC_SITE_URL: `http://localhost:${port}`,
};
const children = [
    spawn(process.execPath, [path.join(root, "tools/play-simulator/server.mjs")], { stdio: "inherit", env }),
    spawn(process.execPath, [path.join(root, "node_modules/next/dist/bin/next"), "dev", "-p", port], { cwd: root, stdio: "inherit", env }),
];
const stop = () => children.forEach((child) => child.kill());
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
children.forEach((child) => child.on("exit", (code) => { stop(); process.exitCode = code ?? 0; }));
