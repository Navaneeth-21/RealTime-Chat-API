-- Supabase grants its public "anon" and "authenticated" roles access to every table
-- in this schema. With row level security on and no policies, they can see and
-- change nothing. The app is unaffected, because it connects as the tables' owner.
ALTER TABLE "users" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "rooms" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "messages" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "room_members" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "read_receipts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "room_invites" ENABLE ROW LEVEL SECURITY;

-- Prisma's own table, which does not exist in the shadow database
ALTER TABLE IF EXISTS "_prisma_migrations" ENABLE ROW LEVEL SECURITY;
