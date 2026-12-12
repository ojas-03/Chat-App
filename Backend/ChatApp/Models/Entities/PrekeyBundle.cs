namespace ChatApp.Models.Entities;

/// <summary>A user's published X3DH key material (public keys only).</summary>
public class PrekeyBundle : IHasCreatedAt, IHasUpdatedAt
{
    public Guid Id { get; set; }
    public Guid UserId { get; set; }
    public required string IdentityPublicKey { get; set; }
    public required string SignedPrekey { get; set; }
    public required string SignedPrekeySignature { get; set; }
    public int SignedPrekeyId { get; set; }
    public DateTime CreatedAt { get; set; }
    public DateTime UpdatedAt { get; set; }

    public User User { get; set; } = null!;
    public ICollection<OneTimePrekey> OneTimePrekeys { get; set; } = [];
}
