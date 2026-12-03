CREATE TABLE IF NOT EXISTS "employee_lead_favourites" (
  "id" SERIAL NOT NULL,
  "customerId" INTEGER NOT NULL,
  "employeeId" INTEGER NOT NULL,
  "leadId" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "employee_lead_favourites_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "employee_lead_favourites_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "employee_lead_favourites_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "employee_lead_favourites_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "employee_lead_favourites_employeeId_leadId_key"
  ON "employee_lead_favourites"("employeeId", "leadId");
CREATE INDEX IF NOT EXISTS "employee_lead_favourites_customerId_employeeId_idx"
  ON "employee_lead_favourites"("customerId", "employeeId");
CREATE INDEX IF NOT EXISTS "employee_lead_favourites_employeeId_idx"
  ON "employee_lead_favourites"("employeeId");
CREATE INDEX IF NOT EXISTS "employee_lead_favourites_leadId_idx"
  ON "employee_lead_favourites"("leadId");
