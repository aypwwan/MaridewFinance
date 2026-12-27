using System;
using System.Windows;
using System.Windows.Media;

namespace MaridewFinance.App
{
    /// <summary>
    /// Modal lock screen shown when the dashboard auto-locks (idle timeout)
    /// or the user clicks "Lock Now". Verifies the account password without
    /// touching the signed-in session; also offers a full sign-out.
    /// </summary>
    public partial class LockWindow : Window
    {
        private readonly AuthService _auth;
        private readonly int _userId;
        private readonly bool _googleAccount;
        private readonly string _googleSub;
        private bool _googleBusy;

        public LockWindow(AuthService auth, int userId, string username)
        {
            InitializeComponent();
            _auth = auth;
            _userId = userId;
            _googleAccount = _auth.IsGoogleAccount(userId);
            _googleSub = _auth.GetGoogleSub(userId) ?? "";
            LockedUserText.Text = $"Signed in as {username}";
            if (_googleAccount)
            {
                // Google accounts have no local password: unlock by confirming
                // the same Google account again.
                PasswordLabel.Visibility = Visibility.Collapsed;
                PasswordBox.Visibility = Visibility.Collapsed;
                UnlockButton.Content = "Unlock with Google";
                HintText.Text = "Google will ask you to confirm your account. Your data is untouched.";
            }
            Loaded += (_, _) =>
            {
                if (_googleAccount) UnlockButton.Focus();
                else PasswordBox.Focus();
            };
        }

        private async void OnUnlock(object sender, RoutedEventArgs e)
        {
            if (_googleAccount)
            {
                await UnlockWithGoogleAsync();
                return;
            }

            var password = PasswordBox.Password;
            if (string.IsNullOrEmpty(password))
            {
                ShowError("Enter your password to unlock.");
                return;
            }

            if (_auth.VerifyPassword(_userId, password))
            {
                ShowError(null);
                DialogResult = true;
                return;
            }

            ShowError("Incorrect password. Try again.");
            PasswordBox.Clear();
            PasswordBox.Focus();
        }

        private async System.Threading.Tasks.Task UnlockWithGoogleAsync()
        {
            if (_googleBusy) return;
            _googleBusy = true;
            UnlockButton.IsEnabled = false;
            UnlockButton.Content = "Opening Google…";
            ShowError(null);
            try
            {
                var result = await GoogleAuth.SignInAsync();
                if (!result.Ok || result.Identity == null)
                {
                    ShowError(result.Error);
                    return;
                }
                if (!string.Equals(result.Identity.GoogleSub, _googleSub, StringComparison.Ordinal))
                {
                    ShowError("That Google account does not match this account.");
                    return;
                }
                ShowError(null);
                UnlockButton.Content = "Unlock with Google";
                UnlockButton.IsEnabled = true;
                _googleBusy = false;
                DialogResult = true;
            }
            finally
            {
                _googleBusy = false;
                UnlockButton.IsEnabled = true;
                UnlockButton.Content = "Unlock with Google";
            }
        }

        private void OnSignOut(object sender, RoutedEventArgs e)
        {
            // Abandon the session entirely: closes the dashboard, returns to
            // the login screen (mirrors the dashboard's sign-out flow).
            DialogResult = false;
            App.LockSignOutRequested = true;
        }

        private void ShowError(string? message)
        {
            if (string.IsNullOrEmpty(message))
            {
                ErrorText.Visibility = Visibility.Collapsed;
                return;
            }
            ErrorText.Text = message;
            ErrorText.Visibility = Visibility.Visible;
        }
    }
}
