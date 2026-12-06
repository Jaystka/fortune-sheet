// Satu-satunya tempat yang perlu diganti untuk memakai database sungguhan (PostgreSQL, MySQL, Prisma, ...).
// Implementasikan `DatabaseAdapter` dari ./host-import (lihat INTEGRATION.md untuk contoh `pg`/Prisma).
import { MemoryAdapter } from "./host-import";

export const db = new MemoryAdapter();
