namespace Orvyx.Models.Entities;

/// <summary>One append-only encrypted record: 12-byte IV followed by an AES-GCM ciphertext.</summary>
public class BackupRecord : IHasCreatedAt
{
    public long Id { get; set; }
    public Guid UserId { get; set; }
    public byte[] Ciphertext { get; set; } = [];
    public DateTime CreatedAt { get; set; }

    public Backup Backup { get; set; } = null!;
}
