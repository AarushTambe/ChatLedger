import express from "express";
import path from "node:path";

const assets = path.resolve(__dirname, "../public");
export const controlAssetsRouter = express.Router();
controlAssetsRouter.use((_req, res, next) => {
  res.set({
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  next();
});
controlAssetsRouter.get("/", (_req, res) => res.sendFile(path.join(assets, "control.html")));
controlAssetsRouter.get("/ui.js", (_req, res) => res.sendFile(path.join(assets, "control.js")));
controlAssetsRouter.get("/ui.css", (_req, res) => res.sendFile(path.join(assets, "control.css")));
