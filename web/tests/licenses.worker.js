// A worker with an npm package in it, for the test of the licenses' build
// plugin (scripts/licenses.test.mjs).
import { decode } from 'blurhash';

globalThis.onmessage = ({ data }) => globalThis.postMessage(decode(data, 8, 8));
