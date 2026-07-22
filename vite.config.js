// ponytail: HTML keeps the /landing-page/... absolute paths nginx needs in prod;
// this middleware strips that prefix so the same files serve at "/" in dev too.
const stripLandingPagePrefix = {
  name: "strip-landing-page-prefix",
  configureServer(server) {
    server.middlewares.use((req, _res, next) => {
      if (req.url?.startsWith("/landing-page/")) {
        req.url = req.url.replace("/landing-page", "") || "/";
      }
      next();
    });
  },
};

export default {
  root: "landing-page",
  plugins: [stripLandingPagePrefix],
  server: {
    open: "/",
  },
};
