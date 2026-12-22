// Loaded before the web client's tests (`node --import`): lets them import /shared/ as the browser does.
import { register } from "node:module";

register("./shared-hooks.js", import.meta.url);
