import type { TestServices } from './helpers/index.js';
import {
  buildSecondTestAccount,
  buildTestAccount,
  createMcpHarness,
  createTestServices,
  type McpHarness,
  TEST_ACCOUNT_NAME,
  waitForDelivery,
} from './helpers/index.js';

describe('Email Draft Operations', () => {
  let services: TestServices;

  beforeAll(async () => {
    services = createTestServices(buildTestAccount());
    // GreenMail does not auto-create Drafts — create it explicitly
    try {
      await services.imapService.createMailbox(TEST_ACCOUNT_NAME, 'Drafts');
    } catch {
      // Already exists, ignore
    }
  });

  afterAll(async () => {
    await services.connections.closeAll();
  });

  // ---------------------------------------------------------------------------
  // save_draft
  // ---------------------------------------------------------------------------

  describe('saveDraft', () => {
    it('should save a draft to Drafts folder', async () => {
      const result = await services.imapService.saveDraft(TEST_ACCOUNT_NAME, {
        to: ['bob@localhost'],
        subject: 'Draft test',
        body: 'This is a draft.',
      });

      expect(result).toBeDefined();
      expect(result.id).toBeTruthy();
      expect(result.mailbox).toBeTruthy();
    });

    it('should save a draft without recipients', async () => {
      const result = await services.imapService.saveDraft(TEST_ACCOUNT_NAME, {
        to: [],
        subject: 'Empty draft',
        body: 'Draft with no recipients.',
      });

      expect(result.id).toBeTruthy();
    });
  });

  // ---------------------------------------------------------------------------
  // send_draft
  // ---------------------------------------------------------------------------

  describe('sendDraft', () => {
    it('should send a saved draft and remove it', async () => {
      // First save a draft
      const draft = await services.imapService.saveDraft(TEST_ACCOUNT_NAME, {
        to: ['bob@localhost'],
        subject: 'Draft to send',
        body: 'This draft will be sent.',
      });

      // Send the draft
      const result = await services.smtpService.sendDraft(
        TEST_ACCOUNT_NAME,
        draft.id,
        draft.mailbox,
      );

      expect(result.messageId).toBeTruthy();

      await waitForDelivery();
    });

    // The draft is written as raw MIME straight into Drafts (not via
    // save_draft, which cannot take attachments yet) so this test stands on
    // its own regardless of the save_draft feature.
    it('keeps the draft attachments when sending it', async () => {
      const recipient = buildSecondTestAccount();
      const recvServices = createTestServices(recipient);

      try {
        const raw = [
          'From: test@localhost',
          'To: bob@localhost',
          'Subject: Draft with attachment',
          'Date: Mon, 01 Jan 2026 00:00:00 +0000',
          'MIME-Version: 1.0',
          'Content-Type: multipart/mixed; boundary="B1"',
          '',
          '--B1',
          'Content-Type: text/plain; charset=utf-8',
          '',
          'Body',
          '--B1',
          'Content-Type: text/plain; name="notiz.txt"',
          'Content-Disposition: attachment; filename="notiz.txt"',
          'Content-Transfer-Encoding: base64',
          '',
          Buffer.from('hallo anhang').toString('base64'),
          '--B1--',
        ].join('\r\n');

        const client = await services.connections.getImapClient(TEST_ACCOUNT_NAME);
        const appended = await client.append('Drafts', Buffer.from(raw), ['\\Draft']);
        const draftId = (appended as unknown as { uid?: number }).uid ?? 0;
        expect(draftId).toBeTruthy();

        await services.smtpService.sendDraft(TEST_ACCOUNT_NAME, draftId, 'Drafts');
        await waitForDelivery();

        const listing = await recvServices.imapService.listEmails(recipient.name, {
          mailbox: 'INBOX',
          subject: 'Draft with attachment',
        });
        expect(listing.items).toHaveLength(1);

        const received = await recvServices.imapService.getEmail(
          recipient.name,
          String(listing.items[0]!.id),
          'INBOX',
        );
        expect(received.attachments.map((a) => a.filename)).toContain('notiz.txt');

        const part = await recvServices.imapService.downloadAttachment(
          recipient.name,
          String(listing.items[0]!.id),
          'INBOX',
          { filename: 'notiz.txt' },
        );
        expect(Buffer.from(part.contentBase64, 'base64').toString()).toBe('hallo anhang');
      } finally {
        await recvServices.connections.closeAll();
      }
    });
  });
});

/**
 * save_draft now takes files. Driven through the real MCP tool layer so the
 * zod schema, the resolver and the MIME composer all run as in production.
 * Only the stored draft is asserted here: sending it is covered by the
 * sendDraft test above.
 */
describe('save_draft with attachments (MCP tool layer)', () => {
  let services: TestServices;
  let harness: McpHarness;

  beforeAll(async () => {
    services = createTestServices(buildTestAccount());
    try {
      await services.imapService.createMailbox(TEST_ACCOUNT_NAME, 'Drafts');
    } catch {
      // Already exists, ignore
    }
    harness = await createMcpHarness(services.imapService, services.smtpService, 25);
  });

  afterAll(async () => {
    await harness.close();
    await services.connections.closeAll();
  });

  it('stores a base64 attachment and shows it on the saved draft', async () => {
    const saved = await harness.call('save_draft', {
      account: TEST_ACCOUNT_NAME,
      to: ['bob@example.test'],
      subject: 'Draft with a stored attachment',
      body: 'see attachment',
      attachments: [
        {
          content: Buffer.from('hallo anhang').toString('base64'),
          filename: 'notiz.txt',
          contentType: 'text/plain',
        },
      ],
    });
    expect(saved.isError).toBe(false);
    expect(saved.text).toContain('notiz.txt');

    const listing = await harness.call('list_emails', {
      account: TEST_ACCOUNT_NAME,
      mailbox: 'Drafts',
      subject: 'Draft with a stored attachment',
      pageSize: 25,
    });
    const id = listing.text.match(/^\[(\d+)\]/m)?.[1];
    expect(id).toBeDefined();

    const email = await harness.call('get_email', {
      account: TEST_ACCOUNT_NAME,
      emailId: id,
      mailbox: 'Drafts',
    });
    expect(email.text).toContain('notiz.txt');
    // BODYSTRUCTURE reports the ENCODED octet count, so assert the shape
    // rather than the 12 raw bytes.
    expect(email.text).toMatch(/notiz\.txt \(text\/plain, \d+(\.\d+)? (B|KB)/);
  });

  it('rejects invalid base64 instead of storing an empty file', async () => {
    const saved = await harness.call('save_draft', {
      account: TEST_ACCOUNT_NAME,
      to: ['bob@example.test'],
      subject: 'Draft with broken attachment',
      body: 'see attachment',
      attachments: [{ content: 'not base64!', filename: 'broken.txt' }],
    });

    expect(saved.isError).toBe(true);
    expect(saved.text).toMatch(/base64/i);
  });
});
