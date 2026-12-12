using System.ComponentModel.DataAnnotations;
using Orvyx.Common;

namespace Orvyx.Models.DTOs;

public sealed record RegisterRequest(
    [Required, EmailAddress, StringLength(ValidationLimits.EmailMaxLength)] string Email,
    [Required, StringLength(ValidationLimits.FullNameMaxLength, MinimumLength = 1)] string FullName,
    [Required, StringLength(ValidationLimits.PasswordMaxBytes, MinimumLength = ValidationLimits.PasswordMinLength)]
    string Password,
    bool RememberMe = true);

public sealed record LoginRequest(
    [Required, StringLength(ValidationLimits.EmailMaxLength)] string Email,
    [Required, StringLength(256)] string Password,
    bool RememberMe = true);

/// <summary>
/// Returned by register/login/refresh. The access token is also set as an httpOnly cookie for
/// browsers; the refresh token is only ever sent as an httpOnly cookie scoped to /api/auth.
/// </summary>
public sealed record AuthResponse(
    UserProfileResponse User,
    string AccessToken,
    DateTime AccessTokenExpiresAt);
