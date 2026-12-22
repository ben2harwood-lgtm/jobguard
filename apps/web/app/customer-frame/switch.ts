// The customer's own pages take the new look only with the new dashboards (design brief 05/16):
// with the setting off, today's pages don't move by a pixel. Read on every request, on the server.
export const newCustomerPages = () => process.env.JOBGUARD_NEW_DASHBOARD === "1";
