using System.ComponentModel.DataAnnotations;
using ChatApp.Common;

namespace ChatApp.Models.DTOs;

/// <summary>The signed-in user's own profile.</summary>
public sealed record UserProfileResponse(
    Guid Id,
    string Email,
    string FullName,
    string? ProfilePic,
    DateTime CreatedAt);

/// <summary>What other users can see about a user.</summary>
public sealed record UserSummaryResponse(
    Guid Id,
    string FullName,
    string? ProfilePic);

/// <summary>multipart/form-data body for PUT /api/users/me. Send at least one field.</summary>
public sealed class UpdateProfileForm
{
    [StringLength(ValidationLimits.FullNameMaxLength, MinimumLength = 1)]
    public string? FullName { get; init; }

    public IFormFile? ProfilePic { get; init; }
}
