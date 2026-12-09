import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ForbiddenException, PayloadTooLargeException } from '@nestjs/common';
import { FileShareAccessStatus, FileSharePermission } from '@prisma/client';
import { StorageManagementService } from './storage-management.service';
import { PrismaService } from '../../prisma/prisma.service';
import { S3Service } from '../s3/s3.service';
import { NotificationService } from '../notification/notification.service';
import { EmailService } from '../email/email.service';
import { STORAGE_QUOTA_BYTES, validateAndInspectUpload } from './storage-management.constants';

describe('StorageManagementService (Private Cloud Storage)', () => {
  let service: StorageManagementService;
  let folders: any[];
  let files: any[];
  let shares: any[];
  let logs: any[];
  let objectStore: Map<string, Buffer>;
  let nextId: number;

  const superAdmin = { id: 1, role: 'SUPER_ADMIN', firstName: 'Root', lastName: 'Admin' };
  const employeeUser = { id: 20, role: 'EMPLOYEE', employee: { id: 50 }, firstName: 'Emp', lastName: 'One' };

  const makeMockFile = (name: string, content: string | Buffer, mime = 'application/pdf'): Express.Multer.File => {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
    return {
      fieldname: 'files',
      originalname: name,
      encoding: '7bit',
      mimetype: mime,
      size: buf.length,
      buffer: buf,
      destination: '',
      filename: name,
      path: '',
      stream: null as any,
    };
  };

  beforeEach(async () => {
    folders = [];
    files = [];
    shares = [];
    logs = [];
    objectStore = new Map();
    nextId = 1;

    const prismaMock: any = {
      storageFolder: {
        findFirst: jest.fn(async ({ where }: any) =>
          folders.find((f) => {
            if (where.id !== undefined && f.id !== where.id) return false;
            if (where.parentId !== undefined && f.parentId !== where.parentId) return false;
            if (where.isDeleted !== undefined && f.isDeleted !== where.isDeleted) return false;
            if (where.name?.equals && f.name.toLowerCase() !== where.name.equals.toLowerCase()) return false;
            return true;
          }) || null,
        ),
        findUnique: jest.fn(async ({ where }: any) => folders.find((f) => f.id === where.id) || null),
        findMany: jest.fn(async ({ where }: any) =>
          folders.filter((f) => {
            if (where?.parentId?.in) return where.parentId.in.includes(f.parentId);
            if (where?.parentId !== undefined && f.parentId !== where.parentId) return false;
            if (where?.isDeleted !== undefined && f.isDeleted !== where.isDeleted) return false;
            return true;
          }),
        ),
        create: jest.fn(async ({ data }: any) => {
          const row = { id: nextId++, isDeleted: false, createdAt: new Date(), updatedAt: new Date(), ...data };
          folders.push(row);
          return row;
        }),
        update: jest.fn(async ({ where, data }: any) => {
          const idx = folders.findIndex((f) => f.id === where.id);
          folders[idx] = { ...folders[idx], ...data };
          return folders[idx];
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          let count = 0;
          folders = folders.map((f) => {
            if (where?.id?.in && !where.id.in.includes(f.id)) return f;
            count++;
            return { ...f, ...data };
          });
          return { count };
        }),
        deleteMany: jest.fn(async ({ where }: any) => {
          const before = folders.length;
          folders = folders.filter((f) => !where.id.in.includes(f.id));
          return { count: before - folders.length };
        }),
        count: jest.fn(async () => folders.filter((f) => !f.isDeleted).length),
      },
      storedFile: {
        aggregate: jest.fn(async ({ where }: any) => {
          const matched = files.filter((f) => {
            if (where?.permanentlyDeletedAt === null && f.permanentlyDeletedAt !== null) return false;
            if (where?.isDeleted !== undefined && f.isDeleted !== where.isDeleted) return false;
            return true;
          });
          const sum = matched.reduce((acc, f) => acc + Number(f.sizeBytes), 0);
          return { _sum: { sizeBytes: BigInt(sum) }, _count: { _all: matched.length } };
        }),
        findFirst: jest.fn(async ({ where }: any) =>
          files.find((f) => {
            if (where?.id !== undefined && f.id !== where.id) return false;
            if (where?.folderId !== undefined && f.folderId !== where.folderId) return false;
            if (where?.originalName !== undefined && f.originalName !== where.originalName) return false;
            if (where?.isDeleted !== undefined && f.isDeleted !== where.isDeleted) return false;
            if (where?.permanentlyDeletedAt === null && f.permanentlyDeletedAt !== null) return false;
            return true;
          }) || null,
        ),
        findMany: jest.fn(async ({ where }: any) =>
          files.filter((f) => {
            if (where?.permanentlyDeletedAt === null && f.permanentlyDeletedAt !== null) return false;
            if (where?.isDeleted !== undefined && f.isDeleted !== where.isDeleted) return false;
            if (where?.OR) {
              return where.OR.some(
                (cond: any) =>
                  (cond.id?.in && cond.id.in.includes(f.id)) ||
                  (cond.folderId?.in && cond.folderId.in.includes(f.folderId)),
              );
            }
            return true;
          }),
        ),
        create: jest.fn(async ({ data }: any) => {
          const row = {
            id: nextId++,
            isDeleted: false,
            permanentlyDeletedAt: null,
            passwordFailedAttempts: 0,
            passwordLockedUntil: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...data,
          };
          files.push(row);
          return row;
        }),
        update: jest.fn(async ({ where, data }: any) => {
          const idx = files.findIndex((f) => f.id === where.id);
          files[idx] = { ...files[idx], ...data };
          return files[idx];
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          let count = 0;
          files = files.map((f) => {
            if (where?.id?.in && !where.id.in.includes(f.id)) return f;
            if (where?.folderId?.in && !where.folderId.in.includes(f.folderId)) return f;
            count++;
            return { ...f, ...data };
          });
          return { count };
        }),
        groupBy: jest.fn(async () => []),
      },
      fileShare: {
        findFirst: jest.fn(async ({ where }: any) =>
          shares.find((s) => {
            if (where?.fileId !== undefined && s.fileId !== where.fileId) return false;
            if (where?.folderId !== undefined && s.folderId !== where.folderId) return false;
            if (where?.sharedWithEmployeeId !== undefined && s.sharedWithEmployeeId !== where.sharedWithEmployeeId) return false;
            if (where?.accessStatus !== undefined && s.accessStatus !== where.accessStatus) return false;
            if (where?.id !== undefined && s.id !== where.id) return false;
            return true;
          }) || null,
        ),
        findMany: jest.fn(async ({ where }: any) =>
          shares
            .filter((s) => {
              if (where?.sharedWithEmployeeId !== undefined && s.sharedWithEmployeeId !== where.sharedWithEmployeeId) return false;
              if (where?.accessStatus !== undefined && s.accessStatus !== where.accessStatus) return false;
              return true;
            })
            .map((s) => ({
              ...s,
              file: s.fileId ? files.find((f) => f.id === s.fileId) || null : null,
              folder: s.folderId ? folders.find((f) => f.id === s.folderId) || null : null,
            })),
        ),
        create: jest.fn(async ({ data }: any) => {
          const row = { id: nextId++, createdAt: new Date(), updatedAt: new Date(), ...data };
          shares.push(row);
          return row;
        }),
        update: jest.fn(async ({ where, data }: any) => {
          const idx = shares.findIndex((s) => s.id === where.id);
          shares[idx] = { ...shares[idx], ...data };
          return shares[idx];
        }),
        deleteMany: jest.fn(async () => ({ count: 0 })),
        count: jest.fn(async () => shares.filter((s) => s.accessStatus === FileShareAccessStatus.ACTIVE).length),
      },
      employee: {
        findMany: jest.fn(async ({ where }: any) =>
          [{ id: 50, firstName: 'Emp', lastName: 'One', email: 'emp@example.com', user: { id: 20, email: 'emp@example.com' } }].filter(
            (e) => where.id.in.includes(e.id),
          ),
        ),
        findFirst: jest.fn(async () => ({ id: 50 })),
      },
      fileAccessLog: {
        create: jest.fn(async ({ data }: any) => {
          logs.push(data);
          return data;
        }),
      },
      $transaction: jest.fn(async (cb: any) => cb(prismaMock)),
    };

    const s3Mock: any = {
      uploadPrivatePdf: jest.fn(async (buf: Buffer, key: string) => {
        objectStore.set(key, buf);
        return { key };
      }),
      readPrivateObject: jest.fn(async (key: string) => objectStore.get(key)!),
      deletePrivateObject: jest.fn(async (key: string) => {
        objectStore.delete(key);
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        StorageManagementService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: S3Service, useValue: s3Mock },
        { provide: NotificationService, useValue: { sendGeneralNotification: jest.fn(async () => undefined) } },
        { provide: EmailService, useValue: { sendEmail: jest.fn(async () => undefined) } },
      ],
    }).compile();

    service = module.get(StorageManagementService);
  });

  it('rejects executables, spoofed PDFs, and sanitizes SVG scripts', () => {
    expect(() => validateAndInspectUpload(Buffer.from('MZ\x90\x00'), 'virus.exe', 'application/octet-stream')).toThrow(BadRequestException);
    expect(() => validateAndInspectUpload(Buffer.from('NOT_A_PDF'), 'fake.pdf', 'application/pdf')).toThrow(BadRequestException);

    const svgRes = validateAndInspectUpload(
      Buffer.from('<svg onload="alert(1)"><script>evil()</script><rect width="10" height="10"/></svg>'),
      'icon.svg',
      'image/svg+xml',
    );
    const cleaned = svgRes.processedBuffer.toString('utf8');
    expect(cleaned).not.toContain('<script');
    expect(cleaned).not.toContain('onload');
    expect(cleaned).toContain('<rect');
  });

  it('enforces exact 1 GB quota and reclaims storage on permanent deletion', async () => {
    // Seed an existing 1 GB - 10 bytes file
    files.push({
      id: 999,
      sizeBytes: BigInt(STORAGE_QUOTA_BYTES - 10),
      isDeleted: false,
      permanentlyDeletedAt: null,
      storageKey: 'private-storage/global/seed',
      storageProvider: 'S3',
    });

    await expect(
      service.uploadFile(superAdmin, makeMockFile('overflow.pdf', '%PDF-1.4\n1234567890')),
    ).rejects.toThrow(PayloadTooLargeException);

    // Permanently delete seed -> quota becomes 100% free
    await service.permanentDeleteItems(superAdmin, { fileIds: [999] });
    const uploaded = await service.uploadFile(superAdmin, makeMockFile('ok.pdf', '%PDF-1.4\nhello'));
    expect(uploaded.originalName).toBe('ok.pdf');
    const overview = await service.getOverview(superAdmin);
    expect(overview.totalBytes).toBe(1073741824);
    expect(overview.usedBytes).toBe(14);
  });

  it('prevents moving a folder into itself or a descendant', async () => {
    const parent = await service.createFolder(superAdmin, { name: 'Parent' });
    const child = await service.createFolder(superAdmin, { name: 'Child', parentId: parent!.id });

    await expect(
      service.moveItems(superAdmin, { folderIds: [parent!.id], targetFolderId: parent!.id }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.moveItems(superAdmin, { folderIds: [parent!.id], targetFolderId: child!.id }),
    ).rejects.toThrow(BadRequestException);
  });

  it('encrypts password-protected files, rejects wrong passwords, rate-limits, and unlocks with token', async () => {
    const uploaded = await service.uploadFile(superAdmin, makeMockFile('secret.pdf', '%PDF-1.4\nTOP_SECRET'), {
      passwordProtect: true,
      password: 'MySecret123',
      confirmPassword: 'MySecret123',
    });

    expect(uploaded!.isPasswordProtected).toBe(true);
    expect(uploaded!.isEncrypted).toBe(true);
    // Stored buffer in S3 must NOT contain plaintext
    const storedRaw = Array.from(objectStore.values())[0].toString('utf8');
    expect(storedRaw).not.toContain('TOP_SECRET');

    // Direct stream without unlock token is rejected
    await expect(service.getFileContentStream(superAdmin, uploaded!.id, { mode: 'download' })).rejects.toThrow(ForbiddenException);

    // Wrong password rejected 5 times -> locked
    for (let i = 0; i < 5; i++) {
      await expect(service.verifyFilePasswordAndIssueToken(superAdmin, uploaded!.id, 'wrong')).rejects.toThrow(ForbiddenException);
    }
    await expect(service.verifyFilePasswordAndIssueToken(superAdmin, uploaded!.id, 'MySecret123')).rejects.toThrow(/Try again/);

    // Reset lock for test, verify valid password issues token & decrypts
    files.find((f) => f.id === uploaded!.id).passwordLockedUntil = null;
    files.find((f) => f.id === uploaded!.id).passwordFailedAttempts = 0;
    const { unlockToken } = await service.verifyFilePasswordAndIssueToken(superAdmin, uploaded!.id, 'MySecret123');
    const streamed = await service.getFileContentStream(superAdmin, uploaded!.id, {
      mode: 'download',
      unlockToken,
    });
    expect(streamed.buffer.toString('utf8')).toContain('TOP_SECRET');
  });

  it('shares files with employees and immediately blocks access upon revocation', async () => {
    const uploaded = await service.uploadFile(superAdmin, makeMockFile('guide.pdf', '%PDF-1.4\nGUIDE'));

    // Unshared employee is blocked
    await expect(service.getFileContentStream(employeeUser, uploaded!.id, { mode: 'preview' })).rejects.toThrow(ForbiddenException);

    // Share with PREVIEW permission only
    await service.shareItems(superAdmin, {
      fileIds: [uploaded!.id],
      employeeIds: [50],
      permission: FileSharePermission.PREVIEW,
    });

    const empList = await service.listEmployeeShared(employeeUser);
    expect(empList.files).toHaveLength(1);

    // Preview allowed, download blocked
    const preview = await service.getFileContentStream(employeeUser, uploaded!.id, { mode: 'preview' });
    expect(preview.buffer.toString('utf8')).toContain('GUIDE');
    await expect(service.getFileContentStream(employeeUser, uploaded!.id, { mode: 'download' })).rejects.toThrow(ForbiddenException);

    // Revoke access -> immediate block
    const shareRecord = shares[0];
    await service.revokeShare(superAdmin, shareRecord.id);
    await expect(service.getFileContentStream(employeeUser, uploaded!.id, { mode: 'preview' })).rejects.toThrow(ForbiddenException);
  });
});
