using System.ComponentModel.DataAnnotations;
using ChatApp.Common;

namespace ChatApp.Models.DTOs;

/// <summary>multipart/form-data body for POST /api/messages/{receiverId}. Text, image, or both.</summary>
public sealed class SendMessageForm
{
    [StringLength(ValidationLimits.MessageTextMaxLength)]
    public string? Text { get; init; }

    public IFormFile? Image { get; init; }
}

public sealed record MessageResponse(
    Guid Id,
    Guid SenderId,
    Guid ReceiverId,
    string? Text,
    string? ImageUrl,
    DateTime CreatedAt);

/// <summary>A chat partner of the current user, newest conversation first.</summary>
public sealed record ConversationResponse(
    UserSummaryResponse User,
    DateTime LastMessageAt);

/// <summary>One page of results. Pass <see cref="NextCursor"/> back as <c>cursor</c> for the next page; null means no more.</summary>
public sealed record PagedResponse<T>(
    IReadOnlyList<T> Items,
    string? NextCursor);
