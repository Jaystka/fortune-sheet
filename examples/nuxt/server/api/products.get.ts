export default defineEventHandler(async (event) => {
  requireUser(event);
  return db.listProducts();
});
