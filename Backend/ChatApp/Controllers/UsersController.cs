using System.ComponentModel.DataAnnotations;
using ChatApp.Common;
using ChatApp.Models.DTOs;
using ChatApp.Services.Interfaces;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace ChatApp.Controllers;

[Authorize]
[ApiController]
[Route("api/users")]
[Produces("application/json")]
public sealed class UsersController(IUserService userService) : ControllerBase
{
    [HttpGet("me")]
    [ProducesResponseType<UserProfileResponse>(StatusCodes.Status200OK)]
    public Task<UserProfileResponse> GetMe(CancellationToken cancellationToken) =>
        userService.GetProfileAsync(User.GetUserId(), cancellationToken);

    /// <summary>Updates the full name and/or profile picture (multipart/form-data).</summary>
    [HttpPut("me")]
    [Consumes("multipart/form-data")]
    [RequestSizeLimit(ValidationLimits.MaxRequestBodyBytes)]
    [ProducesResponseType<UserProfileResponse>(StatusCodes.Status200OK)]
    [ProducesResponseType<ValidationProblemDetails>(StatusCodes.Status400BadRequest)]
    public Task<UserProfileResponse> UpdateMe([FromForm] UpdateProfileForm form, CancellationToken cancellationToken) =>
        userService.UpdateProfileAsync(User.GetUserId(), form, cancellationToken);

    /// <summary>Finds users by name (contains) or exact email.</summary>
    [HttpGet("search")]
    [ProducesResponseType<IReadOnlyList<UserSummaryResponse>>(StatusCodes.Status200OK)]
    public Task<IReadOnlyList<UserSummaryResponse>> Search(
        [FromQuery(Name = "q"), Required, StringLength(ValidationLimits.SearchQueryMaxLength)] string query,
        [FromQuery, Range(1, 50)] int limit = 20,
        CancellationToken cancellationToken = default) =>
        userService.SearchAsync(User.GetUserId(), query, limit, cancellationToken);

    [HttpGet("{userId:guid}")]
    [ProducesResponseType<UserSummaryResponse>(StatusCodes.Status200OK)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status404NotFound)]
    public Task<UserSummaryResponse> GetUser(Guid userId, CancellationToken cancellationToken) =>
        userService.GetSummaryAsync(userId, cancellationToken);
}
