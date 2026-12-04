-- Idempotent: register granular WHATSAPP Inbox permissions and assign to Telecaller / Manager roles.

INSERT INTO "Permission" ("module", "action", "description", "createdAt", "updatedAt")
VALUES
    ('WHATSAPP', 'VIEW', 'View authorized WhatsApp conversations and message history', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
    ('WHATSAPP', 'SEND', 'Reply to customers and send approved WhatsApp templates', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
    ('WHATSAPP', 'MEDIA_UPLOAD', 'Upload images, documents, audio, and video attachments', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
    ('WHATSAPP', 'RESOLVE', 'Resolve or reopen authorized WhatsApp conversations', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
    ('WHATSAPP', 'ASSIGN', 'Assign or reassign WhatsApp conversations to employees', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
    ('WHATSAPP', 'TEMPLATE_VIEW', 'View approved Meta WhatsApp templates in the inbox', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
    ('WHATSAPP', 'MANAGE', 'Manage inbox contacts, tags, CRM links, and chat deletion', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("module", "action") DO UPDATE
SET "description" = EXCLUDED."description",
    "updatedAt" = CURRENT_TIMESTAMP;

-- Grant Telecaller workflow permissions (VIEW, SEND, MEDIA_UPLOAD, RESOLVE, TEMPLATE_VIEW) to Telecaller/BPO/Sales roles
INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT r.id, p.id
FROM "Role" r
CROSS JOIN "Permission" p
WHERE r."deletedAt" IS NULL
  AND UPPER(COALESCE(r.name, '')) ~ '(BPO|TELECALL|TELE_CALL|TELESALES|TELE_SALES|TELESELL)'
  AND NOT (UPPER(COALESCE(r.name, '')) ~ 'VISITOR')
  AND UPPER(p.module) = 'WHATSAPP'
  AND UPPER(p.action) IN ('VIEW', 'SEND', 'MEDIA_UPLOAD', 'RESOLVE', 'TEMPLATE_VIEW')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;

-- Also attach to designation-linked roles whose designation matches Telecaller/BPO
INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT r.id, p.id
FROM "Role" r
INNER JOIN "Designation" d ON d.id = r."designationId"
CROSS JOIN "Permission" p
WHERE r."deletedAt" IS NULL
  AND UPPER(COALESCE(d.name, '') || ' ' || COALESCE(d.code, '')) ~ '(BPO|TELECALL|TELE_CALL|TELESALES|TELE_SALES|TELESELL)'
  AND NOT (UPPER(COALESCE(d.name, '') || ' ' || COALESCE(d.code, '')) ~ 'VISITOR')
  AND UPPER(p.module) = 'WHATSAPP'
  AND UPPER(p.action) IN ('VIEW', 'SEND', 'MEDIA_UPLOAD', 'RESOLVE', 'TEMPLATE_VIEW')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;

-- Grant all WHATSAPP permissions to Manager / Admin roles
INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT r.id, p.id
FROM "Role" r
CROSS JOIN "Permission" p
WHERE r."deletedAt" IS NULL
  AND UPPER(COALESCE(r.name, '')) IN ('MANAGER', 'COMPANY_ADMIN', 'SUPER_ADMIN', 'ADMIN')
  AND UPPER(p.module) = 'WHATSAPP'
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
