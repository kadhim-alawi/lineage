// The reads Lineage shares with other agent sites, through its action bridge. Both are
// pure code: they contact no site and spend no tokens, so every site may call them.
import { LINT_ACTION, FORMATS_ACTION } from "../site-actions.js";

const EVERY_SITE = ["*"];

class BridgeActions {
  static registerActions(actions) {
    actions.register({ ...LINT_ACTION, availability: "bridge", callerOrigins: EVERY_SITE });
    actions.register({ ...FORMATS_ACTION, availability: "bridge", callerOrigins: EVERY_SITE });
  }
}

export const registerActions = BridgeActions.registerActions;
