namespace Orvyx.Models.Entities;

/// <summary>A user's encrypted message-history backup. The server only ever holds opaque bytes.</summary>
public class Backup : IHasCreatedAt, IHasUpdatedAt
{
    public Guid UserId { get; set; }

    /// <summary>16 bytes that let a restoring client tell a wrong recovery key from corrupt data.</summary>
    public byte[] KeyCheck { get; set; } = [];

    public DateTime CreatedAt { get; set; }
    public DateTime UpdatedAt { get; set; }

    public User User { get; set; } = null!;
}
