# RushLock frontend

An interactive view of the RushLock backend: live operations, a concurrency simulator, a walkthrough of the reservation script, the system map and an admin page.

```bash
npm install
npm run dev     # http://localhost:5173, proxied to http://localhost:8080
npm run check   # types, tests and production build
```

Needs Node 20.19 or newer. Set `API_ORIGIN` to use another API, for example `API_ORIGIN=http://localhost:3000 npm run dev`.

## Simulator

- A browser opens about six connections per host. In development, a small relay in the Vite server (`dev/checkoutRelay.ts`) sends the real checkout requests instead. Production builds use the API's own relay, `POST /api/demo/checkout`, which exists when `DEMO_MODE=true`.
- Simulated buyers use `x-dev-user-id`. The API accepts that header only when `JWT_SECRET` is unset and `NODE_ENV` is not `production`. A demo run gets a token that covers all of its buyers and only its own item. With a buyer JWT, a run has one buyer.
- For large bursts, set `RATE_LIMIT_PER_SECOND=10000` in the backend's `.env`.
- "Payments that fail" is the share declined by "Pay for all". "Pay" on one buyer lets you complete or fail that payment. This page simulates the decline and sends nothing to the API, so the unit stays held until the buyer pays or the hold ends.
- Each run with a new item adds a row to `items`. Delete old ones on the Admin page.

## Where the numbers come from

| Number | Source |
|---|---|
| Stock, holds, orders, stream entries | `GET /api/metrics`, polled every 1.5 seconds |
| Waiting for PostgreSQL | Derived: stream entries minus `RESERVED + 2 × (CONFIRMED + EXPIRED)` |
| Refused checkouts | HTTP answers to this page. The backend keeps no count. |
| Event timeline | Socket.IO events for buyers simulated on this page, HTTP refusals, and changes between metrics polls |
| Benchmark results | Copied from the repository README, not live |

"Waiting for PostgreSQL" is only correct while Redis and PostgreSQL share the same history. Resetting one of them, or running the backend tests (test 6 inserts an order without a stream entry), shifts it.

The API does not expose consumer lag, worker health or single steps of a Lua script, so this app does not show them.

## Admin page

Lists items and simulations, changes their total units, and deletes them, one at a time or in bulk, together with their orders. A total cannot go below the units already held or sold. It also shows the security report. It opens with `SECURITY_CODE` from `backend/.env`. The session is kept in memory only, so a reload asks for the code again.

## Hosting

On Vercel, set the root directory to `frontend` and `VITE_API_ORIGIN` to the API's address. Set `CORS_ORIGIN` on the API to the Vercel address. `vercel.json` sends unknown paths to `index.html`. The build reads `../backend/src/scripts`, so keep "Include files outside the root directory" on.

Without `VITE_API_ORIGIN`, serve `dist/` from the same origin as `/api`, `/health` and `/socket.io`.
