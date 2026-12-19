// Multiverse worker thread: runs one chunk of scenarios and posts the results back.
import { parentPort, workerData } from "node:worker_threads";
import { runBatch } from "./multiverse.mjs";

parentPort.postMessage(runBatch(workerData.model, workerData.scenarios, workerData.ticks));
