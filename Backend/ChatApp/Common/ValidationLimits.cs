namespace ChatApp.Common;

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
    public const int MaxPresenceQuerySize = 200;
}
