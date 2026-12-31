// Replaces the vendored sync/zproto.ts in the CLI under test: Zalo's module is never downloaded.
import { plainDecoder } from "../../helpers/fake-phone.js";

export const loadZProto = async () => plainDecoder();
