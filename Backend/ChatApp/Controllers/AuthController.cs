using ChatApp.Configuration;
using ChatApp.Models.DTOs;
using ChatApp.Services.Interfaces;
using ChatApp.Startup;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.Extensions.Options;

namespace ChatApp.Controllers;

[ApiController]
[Route("api/auth")]
[EnableRateLimiting(RateLimitPolicies.Auth)]
[Produces("application/json")]
public sealed class AuthController(IAuthService authService, IOptions<AuthCookieOptions> cookieOptions) : ControllerBase
{
    private SameSiteMode SameSite => cookieOptions.Value.SameSite;

    [HttpPost("register")]
    [ProducesResponseType<AuthResponse>(StatusCodes.Status201Created)]
    [ProducesResponseType<ValidationProblemDetails>(StatusCodes.Status400BadRequest)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status409Conflict)]
    public async Task<ActionResult<AuthResponse>> Register(RegisterRequest request, CancellationToken cancellationToken)
    {
        var result = await authService.RegisterAsync(request, cancellationToken);
        AuthCookies.Write(Response, result, SameSite);
        return Created("/api/users/me", result.ToResponse());
    }

    [HttpPost("login")]
    [ProducesResponseType<AuthResponse>(StatusCodes.Status200OK)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status401Unauthorized)]
    public async Task<ActionResult<AuthResponse>> Login(LoginRequest request, CancellationToken cancellationToken)
    {
        var result = await authService.LoginAsync(request, cancellationToken);
        AuthCookies.Write(Response, result, SameSite);
        return Ok(result.ToResponse());
    }

    /// <summary>Exchanges the refresh-token cookie for a new access token and refresh token.</summary>
    [HttpPost("refresh")]
    [ProducesResponseType<AuthResponse>(StatusCodes.Status200OK)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status401Unauthorized)]
    public async Task<ActionResult<AuthResponse>> Refresh(CancellationToken cancellationToken)
    {
        try
        {
            var result = await authService.RefreshAsync(Request.Cookies[AuthCookies.RefreshToken], cancellationToken);
            AuthCookies.Write(Response, result, SameSite);
            return Ok(result.ToResponse());
        }
        catch
        {
            AuthCookies.Clear(Response, SameSite);
            throw;
        }
    }

    /// <summary>Revokes the current refresh token and clears the auth cookies. Works with an expired access token.</summary>
    [HttpPost("logout")]
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    public async Task<IActionResult> Logout(CancellationToken cancellationToken)
    {
        await authService.LogoutAsync(Request.Cookies[AuthCookies.RefreshToken], cancellationToken);
        AuthCookies.Clear(Response, SameSite);
        return NoContent();
    }
}
