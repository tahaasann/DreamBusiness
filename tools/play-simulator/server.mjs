// A local stand-in for Google's token endpoint and the Android Publisher
// reviews API, so the whole Google Play flow runs without a Play Console
// account or a published app. Behaviour follows Google's public docs:
// https://developers.google.com/android-publisher/reply-to-reviews
//
//   node tools/play-simulator/server.mjs            → http://127.0.0.1:4010
//
// Control it while it runs (POST JSON):
//   /__sim/review      { "packageName", "text", "stars", "language", "version" }
//   /__sim/permission  { "packageName", "canReply": false }
//   /__sim/fault       { "status": 503, "times": 2 }
//   /__sim/key         { "revoked": true }
//   GET /__sim/state
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PLAY_SIM_PORT ?? 4010);
const KEY_FILE = path.join(HERE, ".generated", "service-account.json");
const DAY = 86_400_000;
const SCOPE = "https://www.googleapis.com/auth/androidpublisher";

function loadKey() {
    if (!fs.existsSync(KEY_FILE)) {
        const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
        fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true });
        fs.writeFileSync(
            KEY_FILE,
            JSON.stringify(
                {
                    type: "service_account",
                    project_id: "play-simulator",
                    private_key_id: crypto.randomBytes(20).toString("hex"),
                    private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
                    client_email: "replies@play-simulator.iam.gserviceaccount.com",
                },
                null,
                2,
            ),
        );
    }
    return JSON.parse(fs.readFileSync(KEY_FILE, "utf8"));
}

const key = loadKey();
const publicKey = crypto.createPublicKey(key.private_key);
const seed = JSON.parse(fs.readFileSync(path.join(HERE, "reviews.json"), "utf8"));

const state = {
    revoked: false,
    fault: { status: 0, times: 0 },
    tokens: new Map(),
    apps: new Map(),
    notifications: [],
};

function addReview(app, input) {
    const at = Date.now() - (input.minutesAgo ?? 0) * 60_000;
    const review = {
        reviewId: input.id ?? `gp:${crypto.randomUUID()}`,
        authorName: input.author,
        createdAt: at,
        track: input.track ?? "production",
        user: {
            text: input.text,
            lastModified: at,
            starRating: input.stars,
            reviewerLanguage: input.language ?? "en",
            device: input.device ?? "husky",
            androidOsVersion: input.api ?? 35,
            appVersionCode: input.versionCode ?? 420,
            appVersionName: input.version ?? "4.2.0",
            thumbsUpCount: input.thumbs ?? 0,
            deviceMetadata: { productName: input.deviceName ?? "Pixel 8 Pro", manufacturer: "Google" },
        },
        developer: null,
    };
    app.reviews.push(review);
    return review;
}

for (const item of seed) {
    const app = { packageName: item.packageName, canReply: true, reads: [], replies: [], reviews: [] };
    item.reviews.forEach((review) => addReview(app, review));
    state.apps.set(item.packageName, app);
}

const stamp = (ms) => ({ seconds: String(Math.floor(ms / 1000)), nanos: (ms % 1000) * 1e6 });

function toResource(review) {
    const comments = [{ userComment: { ...review.user, lastModified: stamp(review.user.lastModified) } }];
    if (review.developer) {
        comments.push({ developerComment: { text: review.developer.text, lastModified: stamp(review.developer.at) } });
    }
    return { reviewId: review.reviewId, authorName: review.authorName, comments };
}

const send = (res, status, body) => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body, null, 2));
};
const apiError = (res, status, message, reason) =>
    send(res, status, {
        error: { code: status, message, errors: [{ message, domain: "androidpublisher", reason }], status: reason },
    });

async function readBody(req) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    return Buffer.concat(chunks).toString("utf8");
}

function handleToken(res, raw) {
    const form = new URLSearchParams(raw);
    const deny = (description) => send(res, 400, { error: "invalid_grant", error_description: description });
    if (form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:jwt-bearer") {
        return send(res, 400, { error: "unsupported_grant_type" });
    }
    const [header, claims, signature] = (form.get("assertion") ?? "").split(".");
    if (!header || !claims || !signature) return deny("Bad Request");
    const valid = crypto.verify("RSA-SHA256", Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, "base64url"));
    if (!valid || state.revoked) return deny("Invalid JWT Signature.");
    const claim = JSON.parse(Buffer.from(claims, "base64url").toString("utf8"));
    const now = Date.now() / 1000;
    if (claim.iss !== key.client_email) return deny("Invalid grant: account not found");
    if (claim.aud !== "https://oauth2.googleapis.com/token") return deny("Invalid JWT: bad audience");
    if (claim.scope !== SCOPE) return send(res, 400, { error: "invalid_scope" });
    if (claim.exp < now || claim.exp - claim.iat > 3600) return deny("Invalid JWT: token must be short-lived");
    const token = `ya29.sim-${crypto.randomBytes(16).toString("hex")}`;
    state.tokens.set(token, Date.now() + 3_600_000);
    return send(res, 200, { access_token: token, expires_in: 3599, token_type: "Bearer" });
}

function handleApi(req, res, url, raw) {
    if (state.fault.times > 0) {
        state.fault.times -= 1;
        return apiError(res, state.fault.status, "Simulated failure", state.fault.status === 429 ? "rateLimitExceeded" : "backendError");
    }
    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (!(state.tokens.get(token) > Date.now())) {
        return apiError(res, 401, "Request had invalid authentication credentials.", "authError");
    }
    const match = url.pathname.match(/^\/androidpublisher\/v3\/applications\/([^/]+)\/reviews(?:\/([^/]+?))?(:reply)?$/);
    if (!match) return apiError(res, 404, "Not Found", "notFound");
    const app = state.apps.get(decodeURIComponent(match[1]));
    const reviewId = match[2] && decodeURIComponent(match[2]);
    if (!app) return apiError(res, 404, `Package not found: ${decodeURIComponent(match[1])}.`, "applicationNotFound");
    if (!app.canReply) return apiError(res, 403, "The caller does not have permission", "permissionDenied");

    // Only production reviews that have text, created or edited in the last 7 days.
    const visible = app.reviews
        .filter((r) => r.track === "production" && r.user.text && Date.now() - r.user.lastModified < 7 * DAY)
        .sort((a, b) => b.user.lastModified - a.user.lastModified);

    if (req.method === "POST" && match[3]) {
        app.replies = app.replies.filter((at) => Date.now() - at < DAY);
        if (app.replies.length >= 2000) return apiError(res, 429, "Quota exceeded", "rateLimitExceeded");
        const review = app.reviews.find((r) => r.reviewId === reviewId);
        if (!review) return apiError(res, 404, "Review not found", "notFound");
        const text = String(JSON.parse(raw || "{}").replyText ?? "").replace(/<\/?[a-z][^>]*>/gi, "");
        if (!text || Array.from(text).length > 350) return apiError(res, 400, "Bad Reply Request", "badReplyRequest");
        app.replies.push(Date.now());
        // Google notifies the reviewer about the first reply to a version of the review only.
        const notified = !review.developer || review.developer.at < review.user.lastModified;
        review.developer = { text, at: Date.now() };
        if (notified) state.notifications.push({ reviewId, at: Date.now() });
        return send(res, 200, { result: { replyText: text, lastEdited: stamp(review.developer.at) } });
    }

    app.reads = app.reads.filter((at) => Date.now() - at < 3_600_000);
    if (app.reads.length >= 200) return apiError(res, 429, "Quota exceeded", "rateLimitExceeded");
    app.reads.push(Date.now());
    if (reviewId) {
        const review = visible.find((r) => r.reviewId === reviewId);
        return review ? send(res, 200, toResource(review)) : apiError(res, 404, "Review not found", "notFound");
    }
    const size = Math.min(100, Math.max(1, Number(url.searchParams.get("maxResults") ?? 10)));
    const from = Number(url.searchParams.get("token") ?? 0);
    const page = visible.slice(from, from + size);
    return send(res, 200, {
        ...(page.length ? { reviews: page.map(toResource) } : {}),
        ...(from + size < visible.length ? { tokenPagination: { nextPageToken: String(from + size) } } : {}),
    });
}

function handleControl(req, res, url, raw) {
    const body = raw ? JSON.parse(raw) : {};
    const app = state.apps.get(body.packageName);
    switch (url.pathname) {
        case "/__sim/state":
            return send(res, 200, {
                revoked: state.revoked,
                notifications: state.notifications.length,
                apps: [...state.apps.values()].map((a) => ({
                    packageName: a.packageName,
                    canReply: a.canReply,
                    readsLastHour: a.reads.length,
                    reviews: a.reviews.map((r) => ({ id: r.reviewId, stars: r.user.starRating, track: r.track, reply: r.developer?.text ?? null })),
                })),
            });
        case "/__sim/review":
            return app ? send(res, 200, { reviewId: addReview(app, body).reviewId }) : send(res, 404, { error: "unknown package" });
        case "/__sim/permission":
            if (app) app.canReply = body.canReply !== false;
            return send(res, app ? 200 : 404, { ok: Boolean(app) });
        case "/__sim/fault":
            state.fault = { status: body.status ?? 503, times: body.times ?? 1 };
            return send(res, 200, state.fault);
        case "/__sim/key":
            state.revoked = Boolean(body.revoked);
            state.tokens.clear();
            return send(res, 200, { revoked: state.revoked });
        default:
            return send(res, 404, { error: "unknown control" });
    }
}

http.createServer(async (req, res) => {
    try {
        const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
        const raw = await readBody(req);
        if (url.pathname === "/token") handleToken(res, raw);
        else if (url.pathname.startsWith("/__sim/")) handleControl(req, res, url, raw);
        else handleApi(req, res, url, raw);
        if (!url.pathname.startsWith("/__sim/")) console.log(`[play-sim] ${req.method} ${url.pathname}${url.search} → ${res.statusCode}`);
    } catch (error) {
        send(res, 500, { error: String(error) });
    }
}).listen(PORT, "127.0.0.1", () => {
    console.log(`[play-sim] http://127.0.0.1:${PORT}`);
    console.log(`[play-sim] key to upload: ${KEY_FILE}`);
    console.log(`[play-sim] packages: ${[...state.apps.keys()].join(", ")}`);
});
