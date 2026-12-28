import { type RouteConfig, index, route } from "@react-router/dev/routes";

export default [
  index("routes/home.tsx"),
  route("handover", "routes/handover.ts"),
  route("api/sample", "routes/api.sample.ts"),
] satisfies RouteConfig;
