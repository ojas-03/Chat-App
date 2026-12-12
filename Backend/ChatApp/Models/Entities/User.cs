namespace ChatApp.Models.Entities;

public class User : IHasCreatedAt, IHasUpdatedAt
{
    public Guid Id { get; set; }

    /// <summary>Always stored trimmed and lower-cased (see <c>EmailAddress.Normalize</c>).</summary>
    public required string Email { get; set; }

    public required string FullName { get; set; }
    public required string PasswordHash { get; set; }
    public string? ProfilePicUrl { get; set; }

    /// <summary>Image-storage id of the current profile picture, used to delete it when replaced.</summary>
    public string? ProfilePicPublicId { get; set; }

    public DateTime CreatedAt { get; set; }
    public DateTime UpdatedAt { get; set; }

    public ICollection<Message> SentMessages { get; set; } = [];
    public ICollection<Message> ReceivedMessages { get; set; } = [];
}
