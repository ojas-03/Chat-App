namespace ChatApp.Models.Entities;

/// <summary>
/// A rotating refresh token. Only the SHA-256 hash is stored. Every refresh revokes the presented
/// token and issues a new one in the same <see cref="FamilyId"/>; presenting a revoked token is
/// treated as theft and revokes the whole family.
/// </summary>
public class RefreshToken : IHasCreatedAt
{
    public Guid Id { get; set; }
    public Guid UserId { get; set; }
    public required string TokenHash { get; set; }
    public Guid FamilyId { get; set; }
    public DateTime CreatedAt { get; set; }
    public DateTime ExpiresAt { get; set; }
    public DateTime? RevokedAt { get; set; }
    public Guid? ReplacedByTokenId { get; set; }

    public User User { get; set; } = null!;
}
