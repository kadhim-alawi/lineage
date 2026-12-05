// The reads Tidepool Ferries shares with other agent sites, through its action bridge.
// They run in a hidden frame on this site's origin, with this site's own code, on a fresh
// office with no visitor's bookings. They return only what the public page shows.
import { FerryOffice } from "../js/ferries.js";

const ROUTES = ["harbour-gull", "gull-harbour", "harbour-kelp", "kelp-harbour"];

class BridgeActions {
  /** Every site may call these reads: they return only the public timetable, fares and rules. */
  static EVERY_SITE = ["*"];

  static registerActions(actions) {
    actions.register({
      name: "get_ferry_facts",
      description: "Read today's date, the routes and their daily times, fares, rules, what Tidepool Ferries does not offer, and contact details. Changes nothing. Bookings are made on the Tidepool Ferries page.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.EVERY_SITE,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: () => new FerryOffice().facts(),
    });
    actions.register({
      name: "find_sailings",
      description: "List the sailings on one route on one date, with places left and whether bikes are carried. Changes nothing.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.EVERY_SITE,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["route", "date"],
        properties: {
          route: { type: "string", enum: ROUTES, description: "Route id from website_get_ferry_facts." },
          date: { type: "string", format: "date", description: "Sailing date as YYYY-MM-DD." },
        },
      },
      execute: (args) => new FerryOffice().findSailings(args.route, args.date),
    });
  }
}

export const registerActions = BridgeActions.registerActions;
