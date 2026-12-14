namespace Orvyx.Common;

/// <summary>Input limits shared by request validation and the database schema.</summary>
public static class ValidationLimits
{
    public const int EmailMaxLength = 254;
    public const int FullNameMaxLength = 100;
    public const int PasswordMinLength = 8;

    /// <summary>BCrypt only uses the first 72 bytes of a password; longer input is rejected.</summary>
    public const int PasswordMaxBytes = 72;

    public const int MessageTextMaxLength = 10_000;
    public const int UrlMaxLength = 2048;

    public const int MaxImageBytes = 5 * 1024 * 1024;

    /// <summary>Request body ceiling: one image plus multipart/form overhead.</summary>
    public const int MaxRequestBodyBytes = MaxImageBytes + 1024 * 1024;

    public const int PublicKeyMaxLength = 1024;
    public const int MaxOneTimePrekeysPerUpload = 100;

    public const int SearchQueryMinLength = 2;
    public const int SearchQueryMaxLength = 100;
    public const int MaxPageSize = 100;

    /// <summary>Message ids in one resend-request batch.</summary>
    public const int MaxResendBatchSize = 100;

    /// <summary>Open resend requests one user may have at a time.</summary>
    public const int MaxOpenResendRequests = 500;

    /// <summary>Resend requests expire this long after they are sent.</summary>
    public static readonly TimeSpan ResendRequestLifetime = TimeSpan.FromDays(30);

    public const int BackupKeyCheckBytes = 16;

    /// <summary>12-byte IV plus a 16-byte AES-GCM tag: the smallest possible record.</summary>
    public const int BackupRecordMinBytes = 28;
    public const int BackupRecordMaxBytes = 16 * 1024;
    public const int MaxBackupUploadBatch = 100;
    public const int MaxBackupPageSize = 500;

    /// <summary>A full upload batch as base64url (about 2.2 MB) plus JSON overhead.</summary>
    public const int MaxBackupUploadBodyBytes = 3 * 1024 * 1024;

    public const int MaxPresenceQuerySize = 200;
}
