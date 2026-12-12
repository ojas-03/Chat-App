namespace ChatApp.Services;

public static class EmailAddress
{
    /// <summary>Emails are compared and stored case-insensitively.</summary>
    public static string Normalize(string email) => email.Trim().ToLowerInvariant();
}
